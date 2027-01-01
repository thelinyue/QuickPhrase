//! 普通搜索共用查询：先匹配原文，必要时才生成拼音；非汉字原样保留，避免跨字段误命中。
use crate::{
    model::{Block, Phrase, Result},
    private_local,
    store::{db_error, Store},
};
use pinyin::ToPinyin;
use std::{
    collections::HashMap,
    sync::{Arc, OnceLock},
};

pub(crate) fn private_text(phrase: &Phrase) -> String {
    let mut content = format!("{} {} {}", phrase.title, phrase.text(), phrase.shortcut);
    for block in phrase.segments.iter().flat_map(|s| &s.blocks) {
        if let Block::File { name, .. } = block {
            content.push(' ');
            content.push_str(name);
        }
    }
    content
}

pub(crate) struct IndexedPhrase {
    pub phrase: Phrase,
    pub revision: u64,
    original: OnceLock<String>,
    spelling: OnceLock<(String, String)>,
    title_spelling: OnceLock<MappedSpelling>,
}

impl IndexedPhrase {
    fn new(phrase: Phrase, revision: u64) -> Self {
        Self {
            phrase,
            revision,
            original: OnceLock::new(),
            spelling: OnceLock::new(),
            title_spelling: OnceLock::new(),
        }
    }

    fn original(&self) -> &str {
        self.original
            .get_or_init(|| private_text(&self.phrase).to_lowercase())
    }

    fn spelling(&self) -> &(String, String) {
        self.spelling.get_or_init(|| spell(self.original()))
    }

    pub fn presentation(&self, query: &SearchQuery) -> (u8, Option<String>, Option<String>) {
        query.present(&self.phrase, &self.title_spelling)
    }

    pub fn matches(&self, query: &SearchQuery) -> bool {
        let original = self.original();
        !query.terms.is_empty()
            && query
                .terms
                .iter()
                .zip(&query.literal)
                .all(|(term, literal)| {
                    if original.contains(term) {
                        return true;
                    }
                    // 能转成拼音的汉字不会留在全拼或首字母串中，中文未命中无需展开整条正文。
                    if *literal {
                        return false;
                    }
                    let (full, initials) = self.spelling();
                    full.contains(term) || initials.contains(term)
                })
    }
}

pub(crate) fn spell(original: &str) -> (String, String) {
    let mut full = String::with_capacity(original.len());
    let mut initials = String::with_capacity(original.len());
    for ch in original.chars() {
        if let Some(py) = ch.to_pinyin() {
            full.push_str(py.plain());
            initials.push(py.plain().chars().next().unwrap());
        } else {
            full.push(ch);
            initials.push(ch);
        }
    }
    (full, initials)
}

// 索引归属当前 Store。查询持有独立的只读快照，匹配、拼音和序列化都在释放库锁后进行。
pub(crate) struct PhraseIndex {
    pub library_id: String,
    pub entries: Vec<Arc<IndexedPhrase>>,
    clock: i64,
    data_version: i64,
    generation: String,
    warmed: OnceLock<()>,
}

impl PhraseIndex {
    pub fn prewarm(self: &Arc<Self>) {
        self.warmed.get_or_init(|| {
            let index = Arc::downgrade(self);
            tauri::async_runtime::spawn_blocking(move || {
                let mut start = 0;
                // 换库或同步替换快照后及时结束旧任务，避免后台一直持有旧账号正文。
                while let Some(view) = index.upgrade() {
                    let Some(batch) = view
                        .entries
                        .get(start..)
                        .and_then(|items| items.chunks(128).next())
                    else {
                        break;
                    };
                    for entry in batch {
                        entry.spelling();
                    }
                    start += batch.len();
                    std::thread::yield_now();
                }
            });
        });
    }
}

impl Store {
    pub(crate) fn phrase_index(&self) -> Result<Arc<PhraseIndex>> {
        let tx = self.conn.unchecked_transaction().map_err(db_error)?;
        let data_version = tx
            .query_row("PRAGMA data_version", [], |r| r.get(0))
            .map_err(db_error)?;
        let clock = tx
            .query_row("SELECT value FROM sync_clock WHERE id=1", [], |r| r.get(0))
            .map_err(db_error)?;
        let library_id = private_local::identity(self)?;
        let generation = private_local::meta(self, "generation")?;
        let mut cached = self.search_index.borrow_mut();
        // 其他连接写入（含旧版导入）可能没有触发本机修订，按 SQLite 数据版本重新读取。
        let previous = cached.as_ref().filter(|view| {
            view.library_id == library_id
                && view.generation == generation
                && view.data_version == data_version
                && view.clock <= clock
        });
        if let Some(view) = previous.filter(|view| view.clock == clock) {
            return Ok(view.clone());
        }
        let entries = if let Some(view) = previous {
            // 同步会重写行号，始终以数据库当前顺序为准，未改动的正文和拼音可以共用。
            let by_id: HashMap<_, _> = view
                .entries
                .iter()
                .map(|e| (e.phrase.id.as_str(), e))
                .collect();
            // 大批导入或同步一次性读取变更块。少量修改直接按主键查，不扫描未改动正文。
            let mut changed: HashMap<_, _> = if clock - view.clock > 128 {
                self.read_phrases(false, Some(view.clock))?
                    .into_iter()
                    .map(|p| (p.id.clone(), p))
                    .collect()
            } else {
                HashMap::new()
            };
            let mut stmt = tx.prepare("SELECT p.id, coalesce(r.revision,0) FROM phrases p
                LEFT JOIN sync_revisions r ON r.kind='phrase' AND r.id=p.id ORDER BY p.position,p.rowid").map_err(db_error)?;
            let mut rows = stmt.query([]).map_err(db_error)?;
            let mut entries = Vec::with_capacity(view.entries.len());
            while let Some(row) = rows.next().map_err(db_error)? {
                let id: String = row.get(0).map_err(db_error)?;
                let rev = row.get::<_, i64>(1).map_err(db_error)? as u64;
                if let Some(old) = by_id.get(id.as_str()).filter(|e| e.revision == rev) {
                    entries.push(Arc::clone(old));
                } else {
                    let phrase = match changed.remove(&id) {
                        Some(phrase) => phrase,
                        None => self.phrase(&id)?,
                    };
                    entries.push(Arc::new(IndexedPhrase::new(phrase, rev)));
                }
            }
            entries
        } else {
            let revisions = private_local::revisions(self)?;
            self.phrases()?
                .into_iter()
                .map(|phrase| {
                    let revision = revisions
                        .get(&format!("phrase:{}", phrase.id))
                        .copied()
                        .unwrap_or(0);
                    Arc::new(IndexedPhrase::new(phrase, revision))
                })
                .collect()
        };
        tx.commit().map_err(db_error)?;
        let view = Arc::new(PhraseIndex {
            library_id,
            entries,
            clock,
            data_version,
            generation,
            warmed: OnceLock::new(),
        });
        *cached = Some(view.clone());
        Ok(view)
    }
}

// 标题匹配和高亮共用一次转写。仅在需要拼音定位时构造，随话术修订一起失效。
// 正文只在本次查询内使用映射，避免为长文常驻两份逐字偏移。
struct MappedSpelling {
    forms: [String; 2],
    offsets: Vec<[usize; 2]>,
}

impl MappedSpelling {
    fn new(text: &str) -> Self {
        let mut full = String::with_capacity(text.len());
        let mut initials = String::with_capacity(text.len());
        let mut offsets = Vec::with_capacity(text.chars().count());
        for ch in text.chars() {
            offsets.push([full.len(), initials.len()]);
            if let Some(py) = ch.to_pinyin() {
                let syllable = py.plain();
                full.push_str(syllable);
                initials.push_str(&syllable[..1]);
            } else {
                full.extend(ch.to_lowercase());
                initials.extend(ch.to_lowercase());
            }
        }
        Self {
            forms: [full, initials],
            offsets,
        }
    }

    fn span(&self, text: &str, terms: &[String]) -> Option<(usize, String)> {
        // 先按转写后的字节范围定位，再按原文字符截取，保留大小写及多字节字符。
        for (index, mapped) in self.forms.iter().enumerate() {
            if let Some((hit, len)) = terms
                .iter()
                .filter_map(|term| mapped.find(term).map(|start| (start, term.len())))
                .min()
            {
                let start = self
                    .offsets
                    .partition_point(|offset| offset[index] <= hit)
                    .saturating_sub(1);
                let end = self
                    .offsets
                    .partition_point(|offset| offset[index] < hit + len);
                return Some((start, text.chars().skip(start).take(end - start).collect()));
            }
        }
        None
    }
}

pub struct SearchQuery {
    terms: Vec<String>,
    literal: Vec<bool>,
    request: Option<(Arc<std::sync::atomic::AtomicU64>, u64)>,
}

impl SearchQuery {
    pub fn new(query: &str, exact: bool) -> Self {
        let query = query.trim().to_lowercase();
        let terms = if query.is_empty() {
            vec![]
        } else if exact {
            vec![query]
        } else {
            query.split_whitespace().map(str::to_owned).collect()
        };
        let literal = terms
            .iter()
            .map(|term| term.chars().any(|c| c.to_pinyin().is_some()))
            .collect();
        Self {
            terms,
            literal,
            request: None,
        }
    }

    pub fn track(&mut self, latest: &Arc<std::sync::atomic::AtomicU64>, id: u64) {
        self.request = Some((latest.clone(), id));
    }

    pub fn obsolete(&self) -> bool {
        self.request
            .as_ref()
            .is_some_and(|(latest, id)| latest.load(std::sync::atomic::Ordering::Relaxed) != *id)
    }

    /// 匹配优先级只参与展示排序，同级沿用各话术库的原顺序。
    pub fn presentation(
        &self,
        phrase: &crate::model::Phrase,
    ) -> (u8, Option<String>, Option<String>) {
        self.present(phrase, &OnceLock::new())
    }

    fn present(
        &self,
        phrase: &Phrase,
        spelling: &OnceLock<MappedSpelling>,
    ) -> (u8, Option<String>, Option<String>) {
        let title = phrase.title.to_lowercase();
        let query = self.terms.join(" ");
        if title == query {
            return (0, None, None);
        }
        if title.starts_with(&query) {
            return (1, None, None);
        }
        if !phrase.shortcut.is_empty() && self.matches(&phrase.shortcut) {
            return (2, None, None);
        }
        if self.terms.iter().all(|term| title.contains(term)) {
            return (3, None, None);
        }
        if self.terms.iter().zip(&self.literal).all(|(term, literal)| {
            title.contains(term)
                || (!literal
                    && spelling
                        .get_or_init(|| MappedSpelling::new(&phrase.title))
                        .forms
                        .iter()
                        .any(|form| form.contains(term)))
        }) {
            let matched = spelling
                .get()
                .and_then(|mapping| mapping.span(&phrase.title, &self.terms))
                .map(|(_, word)| word);
            return (4, None, matched);
        }
        let text = phrase
            .text()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        let lower = text.to_lowercase();
        let position = self.terms.iter().filter_map(|term| lower.find(term)).min();
        let (rank, start, matched) = if let Some(index) = position {
            (5, lower[..index].chars().count(), None)
        } else if let Some((index, word)) = MappedSpelling::new(&text).span(&text, &self.terms) {
            (4, index, Some(word))
        } else {
            return (6, None, None);
        };
        if start < 6 {
            return (rank, None, matched);
        }
        let snippet = text.chars().skip(start - 4).take(80).collect::<String>();
        (rank, Some(format!("…{snippet}")), matched)
    }

    pub fn matches(&self, text: &str) -> bool {
        if self.terms.is_empty() {
            return false;
        }
        let original = text.to_lowercase();
        let missing: Vec<_> = self
            .terms
            .iter()
            .filter(|term| !original.contains(term.as_str()))
            .collect();
        if missing.is_empty() {
            return true;
        }
        let (full, initials) = spell(&original);
        missing
            .iter()
            .all(|term| full.contains(term.as_str()) || initials.contains(term.as_str()))
    }
}

/// 指引条目随客户端打包，沿用话术的全拼、首字母及多词匹配，不读取用户库。
#[tauri::command(async)]
pub fn search_guide(query: String, entries: Vec<String>) -> Vec<usize> {
    let query = SearchQuery::new(&query, false);
    entries
        .iter()
        .enumerate()
        .filter_map(|(index, text)| query.matches(text).then_some(index))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn original_pinyin_initials_mixed_and_separators() {
        for query in [
            "技术手册",
            "JISHUSHOUCE",
            "JSSC",
            "UPS技术2026",
            "UPSjishu2026",
            "UPSjs2026",
        ] {
            let text = "技术手册 UPS技术2026.pdf";
            assert!(SearchQuery::new(query, false).matches(text), "{query}");
        }
        assert!(!SearchQuery::new("jishushouce", false).matches("技术 手册"));
        assert!(!SearchQuery::new("js", false).matches("技-术"));
        assert!(!SearchQuery::new("js", false).matches("技UPS术"));
        assert!(!SearchQuery::new("", false).matches("技术"));
    }

    #[test]
    fn fuzzy_requires_all_terms_and_exact_keeps_whitespace() {
        assert!(SearchQuery::new("UPS shouce js", false).matches("UPS技术 手册"));
        assert!(!SearchQuery::new("UPS 丢失", false).matches("UPS技术 手册"));
        assert!(!SearchQuery::new("UPS shouce", true).matches("UPS技术 手册"));
        assert!(SearchQuery::new("jishu shouce", true).matches("UPS技术 手册.pdf"));
    }

    #[test]
    fn ranking_and_deep_matches_use_original_character_boundaries() {
        use crate::model::{Block, Phrase, Segment};
        let mut phrase = Phrase {
            id: String::new(),
            root_id: String::new(),
            group_id: None,
            title: "保修说明".into(),
            shortcut: "Ctrl+J".into(),
            color: String::new(),
            background: String::new(),
            position: 0,
            segments: vec![Segment {
                blocks: vec![Block::Text {
                    text: format!("{}技术手册😀", "😀".repeat(200)),
                }],
            }],
        };
        for (term, rank) in [
            ("保修说明", 0),
            ("保修", 1),
            ("ctrl+j", 2),
            ("说明", 3),
            ("bxsm", 4),
            ("手册", 5),
        ] {
            assert_eq!(SearchQuery::new(term, false).presentation(&phrase).0, rank);
        }
        let indexed = IndexedPhrase::new(phrase.clone(), 1);
        for (term, word) in [
            ("bxsm", "保修说明"),
            ("xiushuo", "修说"),
            ("bx 说明", "保修"),
        ] {
            let query = SearchQuery::new(term, false);
            let (rank, _, highlighted) = indexed.presentation(&query);
            assert_eq!(rank, 4);
            assert_eq!(highlighted.as_deref(), Some(word));
        }
        phrase.title.clear();
        for query in ["jssc", "jishushouce"] {
            let (_, snippet, matched) = SearchQuery::new(query, false).presentation(&phrase);
            assert_eq!(matched.as_deref(), Some("技术手册"));
            assert_eq!(snippet.as_deref(), Some("…😀😀😀😀技术手册😀"));
        }
    }

    #[test]
    fn search_performance_samples() {
        for count in [1_000, 10_000] {
            let records: Vec<_> = (0..count)
                .map(|i| format!("技术手册{i} UPS设备说明2026.pdf 售后服务 联系客服"))
                .collect();
            for input in [
                "技术",
                "jishushouce",
                "jssc",
                "UPS sb",
                "l",
                "li",
                "lian",
                "lianxi",
            ] {
                let query = SearchQuery::new(input, false);
                let start = std::time::Instant::now();
                let matches = records.iter().filter(|text| query.matches(text)).count();
                assert_eq!(matches, count);
                println!(
                    "search records={count} query={input} elapsed_us={}",
                    start.elapsed().as_micros()
                );
            }
        }
    }
}
