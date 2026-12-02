//! 搜索导航键的共用表示。旧单字母仍表示 Alt 导航；标点使用键名，避免 `+` 分隔歧义。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SearchShortcut {
    pub modifiers: u32,
    pub key: u32,
}

pub const PUNCTUATION: &[(&str, u32)] = &[
    ("Semicolon", 0xBA),
    ("Equal", 0xBB),
    ("Comma", 0xBC),
    ("Minus", 0xBD),
    ("Period", 0xBE),
    ("Slash", 0xBF),
    ("Backquote", 0xC0),
    ("BracketLeft", 0xDB),
    ("Backslash", 0xDC),
    ("BracketRight", 0xDD),
    ("Quote", 0xDE),
];

pub fn key_code(key: &str) -> Option<u32> {
    if key.len() == 1 && key.as_bytes()[0].is_ascii_alphanumeric() {
        return Some(key.as_bytes()[0].to_ascii_uppercase() as u32);
    }
    if let Some(n) = key
        .to_ascii_uppercase()
        .strip_prefix('F')
        .and_then(|n| n.parse::<u32>().ok())
        .filter(|n| (1..=24).contains(n))
    {
        return Some(0x70 + n - 1);
    }
    let symbol = match key {
        ";" => "Semicolon",
        "=" => "Equal",
        "," => "Comma",
        "-" => "Minus",
        "." => "Period",
        "/" => "Slash",
        "`" => "Backquote",
        "[" => "BracketLeft",
        "\\" => "Backslash",
        "]" => "BracketRight",
        "'" => "Quote",
        other => other,
    };
    PUNCTUATION
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case(symbol))
        .map(|(_, code)| *code)
}

impl SearchShortcut {
    /// 无 Ctrl／Alt／Win 的标点组合只能在可定位的企微输入区拦截。
    pub fn contextual(&self) -> bool {
        self.modifiers & (1 | 2 | 8) == 0 && PUNCTUATION.iter().any(|(_, key)| *key == self.key)
    }
    pub fn canonical(&self) -> String {
        let mut parts: Vec<String> = [(1, "Ctrl"), (2, "Alt"), (4, "Shift"), (8, "Win")]
            .into_iter()
            .filter(|(bit, _)| self.modifiers & bit != 0)
            .map(|(_, name)| name.into())
            .collect();
        parts.push(
            if let Some((name, _)) = PUNCTUATION.iter().find(|(_, key)| *key == self.key) {
                (*name).into()
            } else if (0x70..=0x87).contains(&self.key) {
                format!("F{}", self.key - 0x70 + 1)
            } else {
                char::from_u32(self.key).unwrap_or_default().to_string()
            },
        );
        parts.join("+")
    }
}

pub fn parse(value: &str) -> Result<SearchShortcut, String> {
    let value = value.trim();
    // 不能把旧 Q 解释成普通单键，否则升级后会抢走打字输入。
    if value.len() == 1 && value.as_bytes()[0].is_ascii_alphanumeric() {
        return Ok(SearchShortcut {
            modifiers: 2,
            key: value.as_bytes()[0].to_ascii_uppercase() as u32,
        });
    }
    let mut modifiers = 0;
    let mut key = None;
    for part in value.split('+').map(str::trim) {
        let bit = match part.to_ascii_lowercase().as_str() {
            "ctrl" | "control" => 1,
            "alt" => 2,
            "shift" => 4,
            "win" | "meta" => 8,
            _ => 0,
        };
        if bit != 0 {
            if key.is_some() || modifiers & bit != 0 {
                return Err("快捷键包含重复修饰键或顺序无效。".into());
            }
            modifiers |= bit;
        } else {
            if key.is_some() {
                return Err("搜索快捷键只支持一个按键及其修饰键。".into());
            }
            key = Some(key_code(part).ok_or("请使用 F1—F24、标准标点键或组合键。")?);
        }
    }
    let key = key.ok_or("请录入搜索快捷键。")?;
    if modifiers == 0
        && !((0x70..=0x87).contains(&key) || PUNCTUATION.iter().any(|(_, k)| *k == key))
    {
        return Err("字母和数字不能作为搜索单键，请同时按修饰键。".into());
    }
    Ok(SearchShortcut { modifiers, key })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn legacy_and_symbol_round_trip() {
        assert_eq!(parse("Q").unwrap(), parse("Alt+Q").unwrap());
        for key in [
            "F2",
            "Slash",
            "Shift+Slash",
            "Shift+Equal",
            "Ctrl+Shift+Q",
            "Ctrl+Backslash",
        ] {
            let parsed = parse(key).unwrap();
            assert_eq!(parse(&parsed.canonical()).unwrap(), parsed);
        }
        assert_eq!(parse("/").unwrap().canonical(), "Slash");
        assert!(parse("Slash").unwrap().contextual());
        assert!(parse("Shift+Equal").unwrap().contextual());
        assert!(!parse("Ctrl+Slash").unwrap().contextual());
        for key in ["", "Ctrl", "Ctrl+Ctrl+Q", "Ctrl+Q+W", "+", "／", "F25"] {
            assert!(parse(key).is_err(), "{key}");
        }
    }
}
