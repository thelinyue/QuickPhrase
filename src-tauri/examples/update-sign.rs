//! 发布工具只从环境变量读取私钥和密码，不输出秘密。客户端仅包含公钥与验证器。
use std::{env, fs, io::Cursor, path::Path};
fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("generate") if args.len() == 3 => {
            let dir = Path::new(&args[2]);
            if dir.join("update.key").exists() {
                return Err("私钥已存在，不能覆盖。".into());
            }
            let password = env::var("QUICKPHRASE_UPDATE_KEY_PASSWORD")
                .map_err(|_| "缺少签名密码环境变量。")?;
            // 沿用已发布客户端支持的签名格式，避免随新版库的默认算法变化。
            let pair = minisign::KeyPair::generate_encrypted_keypair(
                minisign::KeyAlgorithm::Ed25519,
                Some(password),
            )?;
            fs::write(dir.join("update.key"), pair.sk.to_box(None)?.to_bytes())?;
            fs::write(dir.join("update.pub"), pair.pk.to_box()?.to_bytes())?;
        }
        Some(action @ ("sign" | "sign-beta")) if args.len() == 4 => {
            let (secret_var, password_var) = if action == "sign-beta" {
                (
                    "QUICKPHRASE_BETA_PRIVATE_KEY",
                    "QUICKPHRASE_BETA_KEY_PASSWORD",
                )
            } else {
                (
                    "QUICKPHRASE_UPDATE_PRIVATE_KEY",
                    "QUICKPHRASE_UPDATE_KEY_PASSWORD",
                )
            };
            let secret = env::var(secret_var).map_err(|_| "缺少更新签名私钥。")?;
            let password = env::var(password_var).map_err(|_| "缺少更新签名密码。")?;
            let key = minisign::SecretKey::from_box(secret.into(), Some(password))
                .map_err(|_| "更新签名私钥或密码无效。")?;
            let public = minisign::PublicKey::from_file(&args[3])?;
            let data = fs::read(&args[2])?;
            let signature = minisign::sign(Some(&public), &key, Cursor::new(&data), None, None)?;
            minisign::verify(&public, &signature, Cursor::new(&data), true, false, false)?;
            fs::write(format!("{}.minisig", args[2]), signature.to_string())?;
        }
        _ => {
            return Err(
                "用法：update-sign generate <密钥目录> 或 sign / sign-beta <校验清单> <公钥文件>"
                    .into(),
            )
        }
    }
    Ok(())
}
