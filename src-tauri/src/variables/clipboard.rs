//! 剪贴板候选只随本次填写传递，不写回话术。
use super::{Field, Serialize};
use regex::Regex;
use std::{collections::HashMap, sync::LazyLock};

pub(super) type Choices = HashMap<String, Vec<Choice>>;
#[derive(Clone, Serialize, Debug)]
pub(super) struct Choice {
    value: String,
    context: String,
    group: Option<usize>,
}

struct Entry<'a> {
    label: &'a str,
    key: String,
    value: &'a str,
    group: usize,
}

pub(super) struct Source<'a> {
    text: &'a str,
    entries: Vec<Entry<'a>>,
    repeated_groups: bool,
}

fn key(label: &str) -> String {
    label
        .split_whitespace()
        .collect::<String>()
        .trim_end_matches([':', '：', '='])
        .to_ascii_lowercase()
}

fn alias(name: &str) -> &str {
    match name {
        "设备型号" | "产品型号" | "型号" | "model" => "型号",
        "设备sn号" | "设备sn" | "sn号" | "sn" | "设备序列号" | "序列号" | "serialnumber" => {
            "sn"
        }
        "手机号" | "手机号码" | "联系电话" | "联系电话号码" | "电话" => "电话",
        "邮箱" | "邮箱地址" | "电子邮箱" | "email" | "e-mail" => "邮箱",
        "订单号" | "订单编号" | "订单号码" => "订单号",
        "验证码" | "短信验证码" | "动态验证码" => "验证码",
        _ => name,
    }
}

// 只有分隔符后确实出现新字段才切开，网址参数、数字千分位等留在原值里。
static LABEL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?:^|[，,；;])[ ]*(?:【([^】]+)】[ ]*[:：=]?|",
        r"([\p{L}][\p{L}0-9_ -]*?)(?:[ ]*[:：=\t]| {2,}))"
    ))
    .unwrap()
});

impl<'a> Source<'a> {
    pub(super) fn parse(text: &'a str) -> Self {
        let mut entries: Vec<Entry> = Vec::new();
        let mut group = 0;
        let mut pending = false;
        for line in text.lines() {
            let line = line.trim_start();
            if line.is_empty() {
                group += 1;
                pending = false;
                continue;
            }
            let mut labels = LABEL
                .captures_iter(line)
                .filter(|m| !line[m.get(0).unwrap().end()..].starts_with("//"))
                .peekable();
            if labels.peek().is_none() && pending {
                entries.last_mut().unwrap().value = line;
            }
            pending = false;
            while let Some(m) = labels.next() {
                let label = m.get(1).or_else(|| m.get(2)).unwrap().as_str().trim();
                let end = labels
                    .peek()
                    .map_or(line.len(), |next| next.get(0).unwrap().start());
                let value = &line[m.get(0).unwrap().end()..end];
                pending = value.trim().is_empty();
                entries.push(Entry {
                    label,
                    key: key(label),
                    value,
                    group,
                });
            }
        }
        let mut groups = HashMap::new();
        let repeated_groups = entries.iter().any(|entry| {
            groups
                .insert(alias(&entry.key), entry.group)
                .is_some_and(|previous| previous != entry.group)
        });
        Self {
            text,
            entries,
            repeated_groups,
        }
    }

    pub(super) fn resolve(&self, field: &Field, choices: &mut Choices) -> String {
        let mut names: Vec<_> = field
            .labels
            .split([',', '，'])
            .map(key)
            .filter(|s| !s.is_empty())
            .collect();
        if names.is_empty() {
            names.push(key(&field.name));
        }
        let exact = self.entries.iter().any(|entry| names.contains(&entry.key));
        let matched: Vec<_> = self
            .entries
            .iter()
            .filter(|entry| {
                names.iter().any(|name| {
                    if exact {
                        name == &entry.key
                    } else {
                        alias(name) == alias(&entry.key)
                    }
                })
            })
            .collect();
        let unrestricted = matches!(field.format.as_str(), "" | "any");
        let confirm = matched.is_empty() && !unrestricted && self.entries.len() > 1;
        let mut found = Vec::<Choice>::new();
        let mut indices = HashMap::<String, usize>::new();
        let custom = if field.format == "custom" {
            regex::RegexBuilder::new(&field.pattern)
                .size_limit(1024 * 1024)
                .build()
                .ok()
                .zip(super::pattern(&field.pattern).ok())
        } else {
            None
        };
        let mut collect = |text: &str, label: &str, group: Option<usize>| {
            let text = if field.trim { text.trim() } else { text };
            extract(field, text, custom.as_ref(), |value, start| {
                if value.trim().is_empty() || value.contains('\0') {
                    return;
                }
                if let Some(&index) = indices.get(&value) {
                    // 同一型号出现在多组时保留一个选项，但不能用它推断唯一 SN。
                    if found[index].group != group {
                        found[index].group = None;
                    }
                    return;
                }
                let context = if label.is_empty() {
                    let prefix = text[..start].trim_end_matches([' ', ':', '：']);
                    prefix
                        .chars()
                        .rev()
                        .take_while(|c| !"\r\n，,；;".contains(*c))
                        .take(12)
                        .collect::<Vec<_>>()
                        .into_iter()
                        .rev()
                        .collect()
                } else {
                    label.chars().take(20).collect()
                };
                indices.insert(value.clone(), found.len());
                found.push(Choice {
                    value,
                    context,
                    group,
                });
            });
        };
        if confirm {
            for entry in &self.entries {
                collect(entry.value, entry.label, None);
            }
        } else if matched.is_empty() {
            collect(self.text, "", None);
        } else {
            for entry in matched {
                collect(entry.value, entry.label, Some(entry.group));
            }
        }
        // 多台设备中只有一台提供了 SN 时，也必须等用户选定设备，避免跨组拼接。
        let partial =
            self.repeated_groups && found.first().is_some_and(|item| item.group.is_some());
        match found.len() {
            0 => field.initial.clone(),
            1 if !confirm && !partial => found.pop().unwrap().value,
            _ => {
                choices.insert(field.name.clone(), found);
                String::new()
            }
        }
    }
}

static DIGITS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[0-9０-９]+").unwrap());
static CODE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[A-Za-z0-9]+").unwrap());
static PHONE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:\+86[ -]?)?1[3-9][0-9][ -]?[0-9]{4}[ -]?[0-9]{4}").unwrap());
static EMAIL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[a-zA-Z0-9_+.%\-]+@[a-zA-Z0-9\-]+(?:\.[a-zA-Z0-9\-]+)+").unwrap()
});
static URL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)https?://[^\s<>"'“”‘’（），。；！？【】]+"#).unwrap());

fn extract(
    field: &Field,
    text: &str,
    custom: Option<&(Regex, Regex)>,
    mut emit: impl FnMut(String, usize),
) {
    let format = field.format.as_str();
    let re = match format {
        "" | "any" => return emit(text.to_owned(), 0),
        "digits" => &*DIGITS,
        "alphanumeric" => &*CODE,
        "phone" => &*PHONE,
        "email" => &*EMAIL,
        "url" => &*URL,
        "custom" => match custom {
            Some((re, _)) => re,
            None => return,
        },
        _ => return,
    };
    for m in re.find_iter(text) {
        let raw = m.as_str();
        let value = match format {
            "digits" => raw
                .chars()
                .map(|c| match c {
                    '０'..='９' => (b'0' + (c as u32 - '０' as u32) as u8) as char,
                    _ => c,
                })
                .collect(),
            "phone" => {
                if text[..m.start()].ends_with(|c: char| c.is_ascii_digit())
                    || text[m.end()..].starts_with(|c: char| c.is_ascii_digit())
                {
                    continue;
                }
                raw.trim_start_matches("+86").replace([' ', '-'], "")
            }
            "url" => {
                let url = raw.trim_end_matches(['.', ',', ';', '!', '?', ')', ']']);
                if super::check_value(field, url).is_err() {
                    continue;
                }
                url.to_owned()
            }
            "custom" if raw.is_empty() || custom.is_some_and(|(_, full)| !full.is_match(raw)) => {
                continue
            }
            _ => raw.to_owned(),
        };
        emit(value, m.start());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::variables::defaults;

    fn field(name: &str, format: &str) -> Field {
        serde_json::from_value(
            serde_json::json!({"name":name,"kind":"clipboard","trim":true,"format":format}),
        )
        .unwrap()
    }

    #[test]
    fn device_fields_and_aliases() {
        let fields = [
            field("设备型号", "alphanumeric"),
            field("设备SN号", "alphanumeric"),
        ];
        for text in [
            "设备型号：DXP4800\r\n设备SN号：EC671JJ212507FC5",
            "设备型号: DXP4800，设备SN号: EC671JJ212507FC5",
            "型号=DXP4800；sn=EC671JJ212507FC5",
            "产品型号\tDXP4800\nSerial Number\tEC671JJ212507FC5",
            "型号    DXP4800\n设备 SN 号    EC671JJ212507FC5",
            "设备型号：\nDXP4800\n\n设备SN号：\nEC671JJ212507FC5",
            "【Model】DXP4800\n【序列号】EC671JJ212507FC5",
            "型号：其他\n设备型号：DXP4800\nSN号：EC671JJ212507FC5",
        ] {
            let (values, choices) = defaults(&fields, Some(text));
            assert_eq!(values["设备型号"], "DXP4800", "{text}");
            assert_eq!(values["设备SN号"], "EC671JJ212507FC5", "{text}");
            assert!(choices.is_empty());
        }
    }

    #[test]
    fn extract_typed_fragments() {
        for (format, text, expected) in [
            ("digits", "验证码为 ００１２34，重复001234", "001234"),
            (
                "alphanumeric",
                "您的设备序列号为 EC671JJ212507FC5，请妥善保管。",
                "EC671JJ212507FC5",
            ),
            ("phone", "联系 +86 138 1234 5678", "13812345678"),
            ("phone", "电话 138-1234-5678", "13812345678"),
            ("phone", "订单 9138123456789", ""),
            (
                "email",
                "发送至（test+id@example.com）。",
                "test+id@example.com",
            ),
            (
                "url",
                "请访问（https://example.com/order?id=123）查看详情。",
                "https://example.com/order?id=123",
            ),
            ("any", "原文：a\n字段：b", "原文：a\n字段：b"),
        ] {
            assert_eq!(
                defaults(&[field("内容", format)], Some(text)).0["内容"],
                expected,
                "{text}"
            );
        }
    }

    #[test]
    fn explicit_labels_and_invalid_values_never_borrow_other_fields() {
        let mut f = field("编号", "digits");
        f.labels = "工单号， 服务单号".into();
        f.initial = "99".into();
        for (text, expected) in [
            ("服务单号：A001\n编号：2", "001"),
            ("工单号：\n编号：2", "99"),
            ("工单号：无\n编号：2", "99"),
        ] {
            assert_eq!(
                defaults(std::slice::from_ref(&f), Some(text)).0["编号"],
                expected
            );
        }
        let (values, choices) = defaults(&[f], Some("姓名：张三\n年龄：28"));
        assert_eq!(values["编号"], "");
        assert_eq!(choices["编号"][0].context, "年龄");
    }

    #[test]
    fn ordered_distinct_candidates_and_unambiguous_groups() {
        let (_, options) = defaults(&[field("数字", "digits")], Some("EC671JJ212507FC5 671"));
        assert_eq!(
            options["数字"]
                .iter()
                .map(|o| o.value.as_str())
                .collect::<Vec<_>>(),
            ["671", "212507", "5"]
        );
        let fields = [field("型号", "any"), field("SN", "any")];
        let (_, choices) = defaults(
            &fields,
            Some("型号：A\nSN：1\n\n型号：B\nSN：2\n\n型号：A\nSN：3"),
        );
        assert_eq!(choices["型号"][0].group, None);
        assert_eq!(choices["型号"][1].group, choices["SN"][1].group);
        assert_ne!(choices["SN"][0].group, choices["SN"][1].group);
        let (values, choices) = defaults(&fields, Some("型号：A\nSN：1\n\n型号：B\nSN："));
        assert_eq!(values["SN"], "");
        assert_eq!(choices["SN"][0].group, choices["型号"][0].group);
    }
}
