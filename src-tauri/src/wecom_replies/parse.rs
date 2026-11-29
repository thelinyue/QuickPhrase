//! 两套业务表的编号各自独立。SQL 列负责范围筛选，Protobuf 负责原文及归属校验。
use super::{MediaIssue, PersonalReplies, Reply, ReplyGroup, ReplyIssue, ReplyMedia};
use crate::model::Result;
use rusqlite::Connection;
use std::collections::{HashMap, HashSet};

enum Value<'a> {
    Number(u64),
    Bytes(&'a [u8]),
    Fixed,
    Repeated(Vec<&'a [u8]>),
}
fn varint(data: &[u8], pos: &mut usize) -> Result<u64> {
    let mut result = 0;
    for shift in (0..70).step_by(7) {
        let byte = *data.get(*pos).ok_or("Protobuf 整数被截断。")?;
        *pos += 1;
        if shift == 63 && byte > 1 {
            return Err("Protobuf 整数溢出。".into());
        }
        result |= u64::from(byte & 127) << shift;
        if byte < 128 {
            return Ok(result);
        }
    }
    Err("Protobuf 整数无效。".into())
}
fn fields(data: &[u8]) -> Result<HashMap<u64, Value<'_>>> {
    let mut pos = 0;
    let mut result = HashMap::new();
    while pos < data.len() {
        let tag = varint(data, &mut pos)?;
        let number = tag >> 3;
        if number == 0 || number > 0x1fffffff {
            return Err("Protobuf 字段编号无效。".into());
        }
        let value = match tag & 7 {
            0 => Value::Number(varint(data, &mut pos)?),
            wire @ (1 | 2 | 5) => {
                let size = match wire {
                    1 => 8,
                    5 => 4,
                    _ => usize::try_from(varint(data, &mut pos)?)
                        .map_err(|_| "Protobuf 长度溢出。")?,
                };
                let end = pos.checked_add(size).ok_or("Protobuf 长度溢出。")?;
                let bytes = data.get(pos..end).ok_or("Protobuf 字段被截断。")?;
                pos = end;
                if wire == 2 {
                    Value::Bytes(bytes)
                } else {
                    Value::Fixed
                }
            }
            _ => return Err("Protobuf 字段类型尚未支持。".into()),
        };
        // 字段 8 是有序的素材列表，字段 6 是记录范围，并不代表素材类型。
        if number == 8 {
            let Value::Bytes(bytes) = value else {
                return Err("Protobuf 素材字段类型无效。".into());
            };
            let entry = result
                .entry(number)
                .or_insert_with(|| Value::Repeated(Vec::new()));
            if let Value::Repeated(items) = entry {
                if items.len() >= 18 {
                    return Err("单条快捷回复素材数量超过限制。".into());
                }
                items.push(bytes);
            }
        } else if [1, 2, 3, 4, 6, 10].contains(&number) && result.insert(number, value).is_some() {
            return Err("Protobuf 关键字段重复。".into());
        }
    }
    Ok(result)
}
fn number(pb: &HashMap<u64, Value<'_>>, field: u64) -> Result<u64> {
    match pb.get(&field) {
        Some(Value::Number(n)) => Ok(*n),
        _ => Err("Protobuf 编号或内容类型无效。".into()),
    }
}
fn text(pb: &HashMap<u64, Value<'_>>, field: u64) -> Result<String> {
    match pb.get(&field) {
        Some(Value::Bytes(b)) => std::str::from_utf8(b)
            .map(str::to_owned)
            .map_err(|_| "Protobuf 文字不是有效 UTF-8。".into()),
        _ => Err("Protobuf 缺少文字字段。".into()),
    }
}

fn parse_media(raw: &[u8]) -> Result<ReplyMedia> {
    let descriptor = fields(raw)?;
    let image = match number(&descriptor, 1)? {
        14 => true,
        20 => false,
        _ => return Err("含尚未支持的快捷回复素材类型。".into()),
    };
    let Some(Value::Bytes(info)) = descriptor.get(&2) else {
        return Err("快捷回复素材信息缺失。".into());
    };
    let info = fields(info)?;
    let size = number(&info, 4)?;
    let md5 = text(&info, 10)?;
    let source_key = text(&info, 1)?;
    let name = text(&info, 2)?;
    if size == 0
        || size > 128 * 1024 * 1024
        || md5.len() != 32
        || !md5.bytes().all(|c| c.is_ascii_hexdigit())
        || source_key.is_empty()
        || name.trim().is_empty()
    {
        return Err("快捷回复素材信息无效，单个素材需为 1 字节至 128MB。".into());
    }
    Ok(ReplyMedia {
        image,
        source_key,
        name,
        size,
        md5,
        bytes: Vec::new(),
    })
}

fn media(pb: &HashMap<u64, Value<'_>>) -> (Vec<ReplyMedia>, Vec<MediaIssue>) {
    let mut valid = Vec::new();
    let mut issues = Vec::new();
    if let Some(Value::Repeated(items)) = pb.get(&8) {
        for (index, raw) in items.iter().enumerate() {
            match parse_media(raw) {
                Ok(item) => valid.push(item),
                Err(reason) => {
                    let name = fields(raw)
                        .and_then(|descriptor| {
                            let Some(Value::Bytes(info)) = descriptor.get(&2) else {
                                return Err("素材信息缺失。".into());
                            };
                            text(&fields(info)?, 2)
                        })
                        .unwrap_or_else(|_| format!("第 {} 个素材", index + 1));
                    issues.push(MediaIssue { name, reason });
                }
            }
        }
    }
    (valid, issues)
}

fn sql_error(_: rusqlite::Error) -> String {
    "CRM 话术表结构不匹配，当前格式尚未支持。".into()
}

pub fn read(
    db: &Connection,
    account: &str,
    check: &dyn Fn() -> Result<()>,
) -> Result<PersonalReplies> {
    let mut groups = Vec::<ReplyGroup>::new();
    let mut found = false;
    let mut issues = Vec::new();
    let mut ordinals = HashMap::<usize, usize>::new();
    for prefix in ["rapid_reply_", "crm_customer_rapid_reply_"] {
        check()?;
        let group_table = format!("{prefix}groups_personal_v2");
        let item_table = format!("{prefix}items_personal_v2");
        let exists = |name: &str| {
            db.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?1)",
                [name],
                |r| r.get::<_, bool>(0),
            )
            .map_err(sql_error)
        };
        let (has_groups, has_items) = (exists(&group_table)?, exists(&item_table)?);
        if !has_groups && !has_items {
            continue;
        }
        if !has_groups || !has_items {
            return Err("CRM 话术分组表与条目表不完整。".into());
        }
        found = true;
        let mut positions = HashMap::new();
        let mut statement = db
            .prepare(&format!(
                "SELECT CAST(group_id AS TEXT), raw_pb FROM {group_table}
             WHERE reply_type=1 AND CAST(bussiness_group_id AS TEXT)=?1 ORDER BY rowid"
            ))
            .map_err(sql_error)?;
        let rows = statement
            .query_map([account], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?))
            })
            .map_err(sql_error)?;
        for row in rows {
            check()?;
            let (id, bytes) = row.map_err(sql_error)?;
            let pb = fields(&bytes).map_err(|e| format!("企业微信分组解析失败：{e}"))?;
            if number(&pb, 2)?.to_string() != id {
                return Err("企业微信分组编号与 Protobuf 不一致。".into());
            }
            if positions.insert(id.clone(), groups.len()).is_some() {
                return Err("企业微信同一来源表有重复分组编号。".into());
            }
            groups.push(ReplyGroup {
                id: format!("{prefix}{id}"),
                name: text(&pb, 3)?,
                replies: vec![],
            });
        }
        let mut ids = HashSet::new();
        let mut statement = db
            .prepare(&format!(
                "SELECT CAST(reply_id AS TEXT), CAST(group_id AS TEXT), raw_pb FROM {item_table}
             WHERE reply_type=1 AND CAST(bussiness_group_id AS TEXT)=?1 ORDER BY rowid"
            ))
            .map_err(sql_error)?;
        let rows = statement
            .query_map([account], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Vec<u8>>(2)?,
                ))
            })
            .map_err(sql_error)?;
        for row in rows {
            check()?;
            let (id, group_id, bytes) = row.map_err(sql_error)?;
            let index = *positions
                .get(&group_id)
                .ok_or("个人快捷回复找不到同账号的所属分组，请重新读取。")?;
            let group = &mut groups[index];
            let ordinal = ordinals.entry(index).or_default();
            *ordinal += 1;
            if !ids.insert(id.clone()) {
                return Err(format!("分组「{}」有重复话术编号。", group.name));
            }
            let pb = match fields(&bytes) {
                Ok(pb) => pb,
                Err(reason) => {
                    issues.push(ReplyIssue {
                        group: group.name.clone(),
                        ordinal: *ordinal,
                        material: None,
                        reason,
                    });
                    continue;
                }
            };
            // 身份或归属不一致属于来源异常，不能降级为可跳过的内容问题。
            let identity = || -> Result<()> {
                if number(&pb, 2)?.to_string() != id || number(&pb, 3)?.to_string() != group_id {
                    return Err("话术编号或分组归属与 Protobuf 不一致。".into());
                }
                if number(&pb, 6)? != 1 {
                    return Err("个人记录类型与当前筛选范围不一致。".into());
                }
                Ok(())
            };
            identity().map_err(|e| format!("分组「{}」：{e}", group.name))?;
            let text = match text(&pb, 4) {
                Ok(text) => text,
                Err(reason) => {
                    issues.push(ReplyIssue {
                        group: group.name.clone(),
                        ordinal: *ordinal,
                        material: None,
                        reason,
                    });
                    continue;
                }
            };
            let (media, media_issues) = media(&pb);
            group.replies.push(Reply {
                id: format!("{prefix}{id}"),
                group_id: group.id.clone(),
                title: None,
                content_type: Some(1),
                text,
                media,
                ordinal: *ordinal,
                issues: media_issues,
            });
        }
    }
    if !found {
        return Err("此 CRM 数据库没有受支持的新版快捷回复表。".into());
    }
    Ok(PersonalReplies {
        account: account.into(),
        groups,
        issues,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn write_varint(data: &mut Vec<u8>, mut value: u64) {
        while value >= 128 {
            data.push((value as u8 & 127) | 128);
            value >>= 7;
        }
        data.push(value as u8);
    }
    fn number_field(data: &mut Vec<u8>, field: u64, value: u64) {
        write_varint(data, field << 3);
        write_varint(data, value);
    }
    fn text_field(data: &mut Vec<u8>, field: u64, value: &str) {
        write_varint(data, field << 3 | 2);
        write_varint(data, value.len() as u64);
        data.extend_from_slice(value.as_bytes());
    }
    #[test]
    fn filters_business_and_enterprise_keeps_namespaces_and_newlines() {
        let db = Connection::open_in_memory().unwrap();
        let body = "  第一行\r\n\r\nhttps://example.com/\n ";
        for prefix in ["rapid_reply_", "crm_customer_rapid_reply_"] {
            db.execute_batch(&format!("CREATE TABLE {prefix}groups_personal_v2(group_id INTEGER,bussiness_group_id TEXT,reply_type INTEGER,raw_pb BLOB); CREATE TABLE {prefix}items_personal_v2(reply_id INTEGER,group_id INTEGER,bussiness_group_id TEXT,reply_type INTEGER,raw_pb BLOB);")).unwrap();
            for (account, kind) in [("123", 1), ("123", 2), ("456", 1)] {
                let mut group = vec![];
                number_field(&mut group, 2, 7);
                text_field(&mut group, 3, "同名分组");
                db.execute(
                    &format!("INSERT INTO {prefix}groups_personal_v2 VALUES(7,?1,?2,?3)"),
                    rusqlite::params![account, kind, group],
                )
                .unwrap();
                let mut reply = vec![];
                number_field(&mut reply, 2, 8);
                number_field(&mut reply, 3, 7);
                text_field(&mut reply, 4, body);
                number_field(&mut reply, 6, if kind == 1 { 1 } else { 2 });
                db.execute(
                    &format!("INSERT INTO {prefix}items_personal_v2 VALUES(8,7,?1,?2,?3)"),
                    rusqlite::params![account, kind, reply],
                )
                .unwrap();
            }
        }
        let data = read(&db, "123", &|| Ok(())).unwrap();
        assert_eq!(data.groups.len(), 2);
        assert_ne!(data.groups[0].id, data.groups[1].id);
        for group in &data.groups {
            assert_eq!(group.replies.len(), 1);
            assert_eq!(group.replies[0].text, body);
        }
        assert!(super::super::pending("123", data).is_ok());
        for (parent, content_type, reason) in [(9, 1, "归属"), (7, 2, "记录类型")] {
            let mut bad = vec![];
            number_field(&mut bad, 2, 8);
            number_field(&mut bad, 3, parent);
            text_field(&mut bad, 4, body);
            number_field(&mut bad, 6, content_type);
            db.execute("UPDATE rapid_reply_items_personal_v2 SET raw_pb=?1 WHERE reply_type=1 AND bussiness_group_id='123'", [bad]).unwrap();
            let error = read(&db, "123", &|| Ok(())).err().unwrap();
            assert!(error.contains("同名分组") && error.contains(reason));
        }
        db.execute(
            "UPDATE rapid_reply_items_personal_v2 SET raw_pb=x'2280' WHERE reply_type=1",
            [],
        )
        .unwrap();
        let data = read(&db, "123", &|| Ok(())).unwrap();
        assert_eq!(data.issues.len(), 1);
        assert!(data.groups[0].replies.is_empty());
        assert_eq!(data.groups[1].replies[0].text, body);
    }
    #[test]
    fn rejects_truncated_overflow_and_wrong_wire_ids() {
        for data in [
            vec![0],
            vec![0x12, 9, 1],
            vec![
                0x10, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 2,
            ],
            vec![0x16],
            vec![0x10, 1, 0x10, 2],
        ] {
            assert!(fields(&data).is_err());
        }
        let pb = fields(&[0x12, 1, 7]).unwrap();
        assert!(number(&pb, 2).is_err());
        let pb = fields(&[0x1d, b'a', b'b', b'c', b'd']).unwrap();
        assert!(text(&pb, 3).is_err());
    }

    #[test]
    fn reads_ordered_image_and_file_descriptors_and_rejects_unknown_or_damaged_media() {
        fn bytes_field(data: &mut Vec<u8>, field: u64, bytes: &[u8]) {
            write_varint(data, field << 3 | 2);
            write_varint(data, bytes.len() as u64);
            data.extend_from_slice(bytes);
        }
        fn attachment(kind: u64) -> Vec<u8> {
            let mut info = vec![];
            text_field(&mut info, 1, "local-resource-id");
            text_field(
                &mut info,
                2,
                if kind == 14 {
                    "示例.png"
                } else {
                    "示例.pdf"
                },
            );
            number_field(&mut info, 4, 123);
            text_field(&mut info, 10, "0123456789ABCDEF0123456789ABCDEF");
            let mut descriptor = vec![];
            number_field(&mut descriptor, 1, kind);
            bytes_field(&mut descriptor, 2, &info);
            descriptor
        }
        let mut raw = vec![];
        text_field(&mut raw, 4, "文字\r\n\r\n链接");
        number_field(&mut raw, 6, 1);
        bytes_field(&mut raw, 8, &attachment(14));
        bytes_field(&mut raw, 8, &attachment(20));
        let pb = fields(&raw).unwrap();
        assert_eq!(text(&pb, 4).unwrap(), "文字\r\n\r\n链接");
        let (parsed, issues) = media(&pb);
        assert!(issues.is_empty());
        assert_eq!(parsed.len(), 2);
        assert!(parsed[0].image && !parsed[1].image);
        assert_eq!(parsed[1].name, "示例.pdf");
        assert_eq!(parsed[1].size, 123);
        assert!(parsed.iter().all(|m| m.bytes.is_empty()));
        let mut mixed = raw.clone();
        bytes_field(&mut mixed, 8, &attachment(99));
        let (valid, issues) = media(&fields(&mixed).unwrap());
        assert_eq!(valid.len(), 2);
        assert!(valid[0].image && !valid[1].image);
        assert_eq!(issues.len(), 1);
        assert_eq!(issues[0].name, "示例.pdf");
        for descriptor in [attachment(99), vec![0x12, 0x80]] {
            let mut bad = vec![];
            bytes_field(&mut bad, 8, &descriptor);
            let (valid, issues) = media(&fields(&bad).unwrap());
            assert!(valid.is_empty());
            assert_eq!(issues.len(), 1);
        }
        let mut too_many = vec![];
        for _ in 0..19 {
            bytes_field(&mut too_many, 8, &attachment(14));
        }
        assert!(fields(&too_many).is_err());
    }
}
