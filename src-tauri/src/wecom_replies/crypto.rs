//! wxSQLite3 legacy AES-128。第一页有明文片段和移位密文，不能当作普通 CBC 页处理。
use crate::model::Result;
use windows::{core::PCWSTR, Win32::Security::Cryptography::*};
use zeroize::Zeroizing;

pub const PAGE: usize = 4096;
// 防止损坏的 WAL 页号使读取端分配任意大小内存。首版仅处理 512 MiB 内的 CRM 快照。
pub const MAX_DB: usize = 512 * 1024 * 1024;

struct Algorithm(BCRYPT_ALG_HANDLE);
impl Drop for Algorithm {
    fn drop(&mut self) {
        unsafe {
            let _ = BCryptCloseAlgorithmProvider(self.0, 0);
        }
    }
}
struct Hash(BCRYPT_HASH_HANDLE);
impl Drop for Hash {
    fn drop(&mut self) {
        unsafe {
            let _ = BCryptDestroyHash(self.0);
        }
    }
}
struct Key(BCRYPT_KEY_HANDLE);
impl Drop for Key {
    fn drop(&mut self) {
        unsafe {
            let _ = BCryptDestroyKey(self.0);
        }
    }
}

pub struct Cipher {
    aes: Algorithm,
    md5: Algorithm,
}
impl Cipher {
    pub fn new() -> Result<Self> {
        fn open(name: PCWSTR) -> Result<Algorithm> {
            let mut handle = BCRYPT_ALG_HANDLE::default();
            unsafe {
                BCryptOpenAlgorithmProvider(
                    &mut handle,
                    name,
                    PCWSTR::null(),
                    BCRYPT_OPEN_ALGORITHM_PROVIDER_FLAGS(0),
                )
                .ok()
            }
            .map_err(|e| format!("无法初始化 Windows 解密接口：{e}"))?;
            Ok(Algorithm(handle))
        }
        let aes = open(BCRYPT_AES_ALGORITHM)?;
        let mode: Vec<u8> = "ChainingModeCBC\0"
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        unsafe { BCryptSetProperty(BCRYPT_HANDLE(aes.0 .0), BCRYPT_CHAINING_MODE, &mode, 0).ok() }
            .map_err(|e| format!("无法初始化 CBC 模式：{e}"))?;
        Ok(Self {
            aes,
            md5: open(BCRYPT_MD5_ALGORITHM)?,
        })
    }
    pub(super) fn md5(&self, data: &[u8]) -> Result<[u8; 16]> {
        let mut handle = BCRYPT_HASH_HANDLE::default();
        unsafe { BCryptCreateHash(self.md5.0, &mut handle, None, None, 0).ok() }
            .map_err(|e| format!("Windows 页密钥计算失败：{e}"))?;
        let hash = Hash(handle);
        let mut output = [0; 16];
        unsafe {
            BCryptHashData(hash.0, data, 0)
                .ok()
                .and_then(|_| BCryptFinishHash(hash.0, &mut output, 0).ok())
        }
        .map_err(|e| format!("Windows 页密钥计算失败：{e}"))?;
        Ok(output)
    }
    fn material(&self, raw: &[u8; 16], page: u32) -> Result<(Zeroizing<[u8; 16]>, [u8; 16])> {
        let mut input = Zeroizing::new([0u8; 24]);
        input[..16].copy_from_slice(raw);
        input[16..20].copy_from_slice(&page.to_le_bytes());
        input[20..].copy_from_slice(b"sAlT");
        let key = Zeroizing::new(self.md5(input.as_ref())?);
        let mut z = i64::from(page) + 1;
        let mut sequence = [0; 16];
        for bytes in sequence.as_chunks_mut::<4>().0 {
            z = 40692 * (z % 52774) - 3791 * (z / 52774);
            if z < 0 {
                z += 2147483399;
            }
            bytes.copy_from_slice(&(z as u32).to_le_bytes());
        }
        Ok((key, self.md5(&sequence)?))
    }
    fn crypt(
        &self,
        raw: &[u8; 16],
        page: u32,
        input: &[u8],
        encrypt: bool,
    ) -> Result<Zeroizing<Vec<u8>>> {
        let (key, mut iv) = self.material(raw, page)?;
        let mut handle = BCRYPT_KEY_HANDLE::default();
        unsafe { BCryptGenerateSymmetricKey(self.aes.0, &mut handle, None, key.as_ref(), 0).ok() }
            .map_err(|e| format!("Windows 解密密钥初始化失败：{e}"))?;
        let key_handle = Key(handle);
        let mut output = Zeroizing::new(vec![0; input.len()]);
        let mut written = 0;
        let status = unsafe {
            if encrypt {
                BCryptEncrypt(
                    key_handle.0,
                    Some(input),
                    None,
                    Some(&mut iv),
                    Some(&mut output),
                    &mut written,
                    BCRYPT_FLAGS(0),
                )
            } else {
                BCryptDecrypt(
                    key_handle.0,
                    Some(input),
                    None,
                    Some(&mut iv),
                    Some(&mut output),
                    &mut written,
                    BCRYPT_FLAGS(0),
                )
            }
        };
        status
            .ok()
            .map_err(|e| format!("Windows 页面解密失败：{e}"))?;
        if written as usize != input.len() {
            return Err("页面解密长度不一致。".into());
        }
        Ok(output)
    }
    pub fn decrypt(&self, key: &[u8; 16], input: &[u8], page: u32) -> Result<Zeroizing<Vec<u8>>> {
        if input.len() != PAGE || page == 0 {
            return Err("不支持的企业微信数据库页面格式。".into());
        }
        if page != 1 {
            return self.crypt(key, page, input, false);
        }
        let mut ciphertext = Zeroizing::new(Vec::with_capacity(PAGE - 16));
        ciphertext.extend_from_slice(&input[8..16]);
        ciphertext.extend_from_slice(&input[24..]);
        let plain = self.crypt(key, page, &ciphertext, false)?;
        if plain[..8] != input[16..24] {
            return Err("数据库密钥验证失败。".into());
        }
        let mut output = Zeroizing::new(Vec::with_capacity(PAGE));
        output.extend_from_slice(b"SQLite format 3\0");
        output.extend_from_slice(&plain);
        if output[16..18] != [0x10, 0]
            || ![1, 2].contains(&output[18])
            || ![1, 2].contains(&output[19])
            || output[20] != 0
            || output[21..24] != [64, 32, 32]
            || ![2, 5, 10, 13].contains(&output[100])
        {
            return Err("数据库首页结构不匹配，当前加密格式尚未支持。".into());
        }
        Ok(output)
    }
    #[cfg(test)]
    fn encrypt(&self, key: &[u8; 16], input: &[u8], page: u32) -> Vec<u8> {
        if page != 1 {
            return self.crypt(key, page, input, true).unwrap().to_vec();
        }
        let encrypted = self.crypt(key, page, &input[16..], true).unwrap();
        let mut output = vec![0; PAGE];
        output[..8].copy_from_slice(&encrypted[..8]);
        output[8..16].copy_from_slice(&encrypted[..8]);
        output[16..24].copy_from_slice(&input[16..24]);
        output[24..].copy_from_slice(&encrypted[8..]);
        output
    }
}

fn word(data: &[u8], offset: usize) -> u32 {
    u32::from_be_bytes(data[offset..offset + 4].try_into().unwrap())
}
fn checksum(data: &[u8], mut state: (u32, u32), little: bool) -> (u32, u32) {
    for pair in data.as_chunks::<8>().0 {
        let number = |s: &[u8]| {
            if little {
                u32::from_le_bytes(s.try_into().unwrap())
            } else {
                u32::from_be_bytes(s.try_into().unwrap())
            }
        };
        state.0 = state
            .0
            .wrapping_add(number(&pair[..4]))
            .wrapping_add(state.1);
        state.1 = state
            .1
            .wrapping_add(number(&pair[4..]))
            .wrapping_add(state.0);
    }
    state
}

/// 校验和在密文上计算。只有最后有效提交及之前的帧可以进入内存数据库。
pub fn reconstruct(
    cipher: &Cipher,
    key: &[u8; 16],
    db: &[u8],
    wal: &[u8],
    check: &dyn Fn() -> Result<()>,
) -> Result<Zeroizing<Vec<u8>>> {
    if db.is_empty() || !db.len().is_multiple_of(PAGE) || db.len() > MAX_DB {
        return Err("CRM 数据库大小或页面格式不支持。".into());
    }
    let mut output = Zeroizing::new(Vec::with_capacity(db.len()));
    for (index, page) in db.as_chunks::<PAGE>().0.iter().enumerate() {
        check()?;
        output.extend_from_slice(&cipher.decrypt(key, page, index as u32 + 1)?);
    }
    if !wal.is_empty() {
        if wal.len() < 32
            || ![0x377f0682, 0x377f0683].contains(&word(wal, 0))
            || word(wal, 4) != 3007000
            || word(wal, 8) != PAGE as u32
        {
            return Err("WAL 格式不匹配，请等待企业微信写入完成后重新读取。".into());
        }
        let little = word(wal, 0) == 0x377f0682;
        let mut state = checksum(&wal[..24], (0, 0), little);
        if state != (word(wal, 24), word(wal, 28)) {
            return Err("WAL 头校验失败，请重新读取。".into());
        }
        let mut frames = Vec::new();
        let mut commit = None;
        for frame in wal[32..].as_chunks::<{ PAGE + 24 }>().0 {
            check()?;
            // 重置 WAL 后预分配的旧尾部由 salt 区分，不属于本次日志。
            if frame[8..16] != wal[16..24] {
                break;
            }
            let next = checksum(&frame[24..], checksum(&frame[..8], state, little), little);
            if next != (word(frame, 16), word(frame, 20)) {
                return Err("WAL 帧校验失败，请重新读取。".into());
            }
            let page = word(frame, 0);
            let size = word(frame, 4);
            if page == 0 || page as usize > MAX_DB / PAGE || size as usize > MAX_DB / PAGE {
                return Err("WAL 页号或提交大小无效。".into());
            }
            frames.push((page, &frame[24..]));
            state = next;
            if size != 0 {
                commit = Some((frames.len(), size as usize * PAGE));
            }
        }
        if let Some((count, size)) = commit {
            for (page, data) in &frames[..count] {
                check()?;
                let end = *page as usize * PAGE;
                if output.len() < end {
                    output.resize(end, 0);
                }
                output[end - PAGE..end].copy_from_slice(&cipher.decrypt(key, data, *page)?);
            }
            output.resize(size, 0);
        }
    }
    // 已回放日志的独立内存副本使用 rollback 标记，避免 SQLite 再打开 WAL 文件。
    output[18..20].copy_from_slice(&[1, 1]);
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn first_page_and_wal_only_apply_committed_frames() {
        let cipher = Cipher::new().unwrap();
        let key = [0x39; 16];
        let mut page = vec![0; PAGE];
        page[..16].copy_from_slice(b"SQLite format 3\0");
        page[16..24].copy_from_slice(&[16, 0, 2, 2, 0, 64, 32, 32]);
        page[100] = 13;
        let encrypted = cipher.encrypt(&key, &page, 1);
        assert_eq!(&*cipher.decrypt(&key, &encrypted, 1).unwrap(), &page);
        assert!(cipher.decrypt(&[0; 16], &encrypted, 1).is_err());
        let mut invalid = encrypted.clone();
        invalid[16] ^= 1;
        assert!(cipher.decrypt(&key, &invalid, 1).is_err());
        for little in [true, false] {
            let mut wal = vec![0; 32];
            wal[..4]
                .copy_from_slice(&(if little { 0x377f0682u32 } else { 0x377f0683 }).to_be_bytes());
            wal[4..8].copy_from_slice(&3007000u32.to_be_bytes());
            wal[8..12].copy_from_slice(&(PAGE as u32).to_be_bytes());
            wal[16..24].copy_from_slice(&[1; 8]);
            let mut state = checksum(&wal[..24], (0, 0), little);
            wal[24..28].copy_from_slice(&state.0.to_be_bytes());
            wal[28..32].copy_from_slice(&state.1.to_be_bytes());
            for (value, size) in [(7u8, 2u32), (9, 0)] {
                let mut frame = vec![0; 24];
                frame[..4].copy_from_slice(&2u32.to_be_bytes());
                frame[4..8].copy_from_slice(&size.to_be_bytes());
                frame[8..16].copy_from_slice(&[1; 8]);
                frame.extend_from_slice(&cipher.encrypt(&key, &vec![value; PAGE], 2));
                state = checksum(&frame[24..], checksum(&frame[..8], state, little), little);
                frame[16..20].copy_from_slice(&state.0.to_be_bytes());
                frame[20..24].copy_from_slice(&state.1.to_be_bytes());
                wal.extend(frame);
            }
            let out = reconstruct(&cipher, &key, &encrypted, &wal, &|| Ok(())).unwrap();
            assert_eq!(out.len(), PAGE * 2);
            assert_eq!(&out[PAGE..], &vec![7; PAGE]);
            assert!(
                reconstruct(&cipher, &key, &encrypted, &wal[..31], &|| Ok(()))
                    .unwrap_err()
                    .contains("格式")
            );
            let mut bad_header = wal.clone();
            bad_header[24] ^= 1;
            assert!(
                reconstruct(&cipher, &key, &encrypted, &bad_header, &|| Ok(()))
                    .unwrap_err()
                    .contains("头校验")
            );
            // 未提交的半帧，以及 WAL 重置后 salt 不同的预分配尾部，都不能覆盖已提交页。
            let mut old_tail = wal.clone();
            old_tail[32 + PAGE + 24 + 8] ^= 1;
            for tail in [&old_tail[..], &wal[..wal.len() - 1]] {
                let recovered = reconstruct(&cipher, &key, &encrypted, tail, &|| Ok(())).unwrap();
                assert_eq!(&recovered[PAGE..], &vec![7; PAGE]);
            }
            *wal.last_mut().unwrap() ^= 1;
            assert!(reconstruct(&cipher, &key, &encrypted, &wal, &|| Ok(()))
                .unwrap_err()
                .contains("帧校验"));
        }
    }
}
