//! 独立令牌保存在 Windows 凭据管理器，只在用户复制连接配置时返回，不进入 SQLite 或日志。
use crate::model::Result;

#[cfg(windows)]
fn target_name(prefix: &str, partition: &str) -> Vec<u16> {
    format!("{prefix}/mcp/{partition}")
        .encode_utf16()
        .chain(Some(0))
        .collect()
}

#[cfg(windows)]
fn write_target(prefix: &str, partition: &str, token: &str) -> Result<()> {
    use windows::{core::PWSTR, Win32::Security::Credentials::*};
    let mut target = target_name(prefix, partition);
    let mut bytes = token.as_bytes().to_vec();
    let credential = CREDENTIALW {
        Type: CRED_TYPE_GENERIC,
        TargetName: PWSTR(target.as_mut_ptr()),
        CredentialBlobSize: bytes.len() as u32,
        CredentialBlob: bytes.as_mut_ptr(),
        Persist: CRED_PERSIST_LOCAL_MACHINE,
        ..Default::default()
    };
    unsafe { CredWriteW(&credential, 0) }
        .map_err(|_| "无法将AI 连接令牌写入 Windows 凭据管理器。".into())
}

#[cfg(windows)]
fn read_target(prefix: &str, partition: &str) -> Result<Option<String>> {
    use windows::{
        core::PCWSTR,
        Win32::{Foundation::ERROR_NOT_FOUND, Security::Credentials::*},
    };
    let target = target_name(prefix, partition);
    let mut credential = std::ptr::null_mut();
    match unsafe {
        CredReadW(
            PCWSTR(target.as_ptr()),
            CRED_TYPE_GENERIC,
            None,
            &mut credential,
        )
    } {
        Ok(()) => unsafe {
            let bytes = std::slice::from_raw_parts(
                (*credential).CredentialBlob,
                (*credential).CredentialBlobSize as usize,
            );
            let value = String::from_utf8(bytes.to_vec())
                .map_err(|_| "Windows AI 连接令牌无法读取。".to_owned());
            CredFree(credential.cast());
            value.map(Some)
        },
        Err(e) if e.code() == ERROR_NOT_FOUND.to_hresult() => Ok(None),
        Err(_) => Err("无法读取 Windows 凭据管理器。".into()),
    }
}

#[cfg(windows)]
fn delete_target(prefix: &str, partition: &str) -> Result<()> {
    use windows::{
        core::PCWSTR,
        Win32::{Foundation::ERROR_NOT_FOUND, Security::Credentials::*},
    };
    let target = target_name(prefix, partition);
    match unsafe { CredDeleteW(PCWSTR(target.as_ptr()), CRED_TYPE_GENERIC, None) } {
        Ok(()) => Ok(()),
        Err(e) if e.code() == ERROR_NOT_FOUND.to_hresult() => Ok(()),
        Err(_) => Err("无法清除 Windows AI 连接令牌。".into()),
    }
}

#[cfg(windows)]
pub fn write(partition: &str, token: &str) -> Result<()> {
    write_target("QuickPhrase", partition, token)?;
    let _ = delete_target("Shanyu", partition);
    Ok(())
}
#[cfg(windows)]
pub fn read(partition: &str) -> Result<Option<String>> {
    if let Some(value) = read_target("QuickPhrase", partition)? {
        return Ok(Some(value));
    }
    // 兼容旧版凭据前缀 Shanyu/mcp/，命中后迁移到 QuickPhrase/mcp/ 并清理旧条目。
    let Some(value) = read_target("Shanyu", partition)? else {
        return Ok(None);
    };
    if write_target("QuickPhrase", partition, &value).is_ok() {
        let _ = delete_target("Shanyu", partition);
    }
    Ok(Some(value))
}
#[cfg(windows)]
pub fn delete(partition: &str) -> Result<()> {
    delete_target("QuickPhrase", partition)?;
    delete_target("Shanyu", partition)
}
#[cfg(not(windows))]
pub fn write(_: &str, _: &str) -> Result<()> {
    Err("AI 连接令牌需要 Windows 凭据管理器。".into())
}
#[cfg(not(windows))]
pub fn read(_: &str) -> Result<Option<String>> {
    Ok(None)
}
#[cfg(not(windows))]
pub fn delete(_: &str) -> Result<()> {
    Ok(())
}
