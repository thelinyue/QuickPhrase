//! 普通搜索共用查询：先匹配原文，必要时才生成拼音；非汉字原样保留，避免跨字段误命中。
use pinyin::ToPinyin;

pub struct SearchQuery {
    terms: Vec<String>,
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
        Self { terms }
    }

    /// 匹配优先级只参与展示排序，同级沿用各话术库的原顺序。
    pub fn presentation(
        &self,
        phrase: &crate::model::Phrase,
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
        if self.matches(&title) {
            let matched = self.pinyin_span(&phrase.title).map(|(_, word)| word);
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
        } else if let Some((index, word)) = self.pinyin_span(&text) {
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

    // 拼音及首字母的字节下标不能直接用于截取中文原文。
    fn pinyin_span(&self, text: &str) -> Option<(usize, String)> {
        for initials in [false, true] {
            let mut mapped = String::new();
            let mut offsets = Vec::new();
            for ch in text.chars() {
                offsets.push(mapped.len());
                if let Some(py) = ch.to_pinyin() {
                    let syllable = py.plain();
                    mapped.push_str(if initials { &syllable[..1] } else { syllable });
                } else {
                    mapped.extend(ch.to_lowercase());
                }
            }
            if let Some((hit, len)) = self
                .terms
                .iter()
                .filter_map(|term| mapped.find(term).map(|start| (start, term.len())))
                .min()
            {
                let start = offsets
                    .partition_point(|offset| *offset <= hit)
                    .saturating_sub(1);
                let end = offsets.partition_point(|offset| *offset < hit + len);
                return Some((start, text.chars().skip(start).take(end - start).collect()));
            }
        }
        None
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
        missing
            .iter()
            .all(|term| full.contains(term.as_str()) || initials.contains(term.as_str()))
    }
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
