//! 商店优先更新协议：官方回退仅改写固定 GitHub 地址，所有可执行内容由内置公钥认证。
//! latest 是不可信的发现线索，固定版本的清单、说明和安装器验证后才交给界面。
use futures_util::StreamExt;
use reqwest::{Client, Url};
use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, path::Path, time::Duration};
use tokio::io::AsyncWriteExt;
use tokio_util::sync::CancellationToken;

pub type Result<T> = std::result::Result<T, String>;
pub const RELEASES: &str = "https://github.com/thelinyue/QuickPhrase/releases";
pub const PUBLIC_KEY: &str = include_str!("../update.pub");
pub const BETA_PUBLIC_KEY: &str = include_str!("../update-beta.pub");

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Channel {
    #[default]
    Stable,
    Beta,
}
impl Channel {
    pub fn key(self) -> &'static str {
        match self {
            Self::Stable => PUBLIC_KEY,
            Self::Beta => BETA_PUBLIC_KEY,
        }
    }
    fn app_id(self) -> &'static str {
        match self {
            Self::Stable => "quickphrase",
            Self::Beta => "quickphrase-beta",
        }
    }
    pub fn accepts(self, version: &Version) -> bool {
        if !version.build.is_empty() {
            return false;
        }
        match self {
            Self::Stable => version.pre.is_empty(),
            Self::Beta => {
                [version.major, version.minor, version.patch]
                    .iter()
                    .all(|v| *v <= u16::MAX.into())
                    && version.pre.as_str().strip_prefix("beta.").is_some_and(|n| {
                        n.bytes().all(|b| b.is_ascii_digit())
                            && n.parse::<u64>().is_ok_and(|v| v > 0)
                    })
            }
        }
    }
}

pub const MAX_INSTALLER: u64 = 512 * 1024 * 1024;
#[path = "update_store.rs"]
mod store;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Config {
    pub automatic: bool,
    pub channel: Channel,
    pub route: String,
    pub custom_proxy: String,
    pub store_url: String,
    pub external_store_url: String,
}
impl Default for Config {
    fn default() -> Self {
        Self {
            automatic: true,
            channel: Channel::Stable,
            route: "default".into(),
            custom_proxy: String::new(),
            store_url: "http://192.168.101.104:9863".into(),
            external_store_url: "https://ugd.linyue.vip".into(),
        }
    }
}
impl Config {
    fn stores(&self) -> impl Iterator<Item = store::Endpoint<'_>> {
        [
            store::Endpoint {
                root: &self.store_url,
                local: true,
            },
            store::Endpoint {
                root: &self.external_store_url,
                local: false,
            },
        ]
        .into_iter()
        .filter(|endpoint| !endpoint.root.is_empty())
    }
    pub fn normalize(mut self) -> Result<Self> {
        self.store_url = self.store_url.trim().trim_end_matches('/').to_string();
        self.external_store_url = self
            .external_store_url
            .trim()
            .trim_end_matches('/')
            .to_string();
        if !self.external_store_url.is_empty() {
            if store::root(&self.external_store_url)?.scheme() != "https" {
                return Err("工具商店外网地址须使用 HTTPS。".into());
            }
            if self.external_store_url == self.store_url {
                // 旧版可能已将外网地址填入唯一的商店输入框，保留该入口和自动检查偏好。
                self.external_store_url.clear();
            }
        }
        if self.channel == Channel::Beta && self.stores().next().is_none() {
            return Err("Beta 更新仅来自工具商店，请先填写商店地址。".into());
        }
        if !self.store_url.is_empty() {
            store::root(&self.store_url)?;
        }
        if !["default", "backup", "custom", "direct"].contains(&self.route.as_str()) {
            return Err("请选择有效的 GitHub 下载线路。".into());
        }
        self.custom_proxy = self.custom_proxy.trim().into();
        if !self.custom_proxy.is_empty() {
            let mut url =
                Url::parse(&self.custom_proxy).map_err(|_| "代理地址无效，请填写 HTTPS 地址。")?;
            if url.scheme() != "https"
                || url.host_str().is_none()
                || !url.username().is_empty()
                || url.password().is_some()
                || url.query().is_some()
                || url.fragment().is_some()
            {
                return Err(
                    "代理地址必须使用 HTTPS，且不能包含账号、密码、查询参数或片段。".into(),
                );
            }
            if !url.path().ends_with('/') {
                url.set_path(&format!("{}/", url.path()));
            }
            self.custom_proxy = url.to_string();
        }
        if self.route == "custom" && self.custom_proxy.is_empty() {
            return Err("请填写自定义代理地址。".into());
        }
        Ok(self)
    }
    pub fn url(&self, original: &str) -> Result<String> {
        if self.channel == Channel::Beta {
            return Err("Beta 更新仅支持工具商店。".into());
        }
        if !original.starts_with(&format!("{RELEASES}/")) {
            return Err("更新地址不属于官方发布仓库。".into());
        }
        let config = self.clone().normalize()?;
        let prefix = match config.route.as_str() {
            "default" => "https://gh-proxy.com/",
            "backup" => "https://ghfast.top/",
            "custom" => &config.custom_proxy,
            _ => "",
        };
        Ok(format!("{prefix}{original}"))
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub version: String,
    pub rid: String,
    pub release_channel: String,
    pub artifacts: Vec<String>,
    #[serde(default)]
    pub notes: String,
}
impl Manifest {
    pub fn version(&self) -> Result<Version> {
        let v = Version::parse(&self.version).map_err(|_| "更新版本号无效。")?;
        let channel = match self.release_channel.as_str() {
            "stable" => Channel::Stable,
            "beta" => Channel::Beta,
            _ => return Err("更新通道无效。".into()),
        };
        if !channel.accepts(&v) || self.rid != "win-x64" {
            return Err("更新版本、通道或 Windows x64 平台不匹配。".into());
        }
        Ok(v)
    }
    pub fn installer(&self) -> String {
        format!("QuickPhrase-Setup-{}-x64.exe", self.version)
    }
}

/// 已验证的清单只保留本次固定版本的安装器摘要，不接受前端提供的地址或摘要。
#[derive(Clone)]
pub struct Release {
    pub manifest: Manifest,
    pub hash: String,
    pub store: Option<String>,
    pub download_name: Option<String>,
    pub signed_files: [Vec<u8>; 3],
}
pub const SIGNED_FILES: [(&str, u64); 3] = [
    ("SHA256SUMS.txt", 32 * 1024),
    ("SHA256SUMS.txt.minisig", 4096),
    ("release-manifest.json", 512 * 1024),
];
pub fn sha256(bytes: &[u8]) -> String {
    finish_sha256(Sha256::new_with_prefix(bytes))
}

// 清单、流式下载和安装前复核都使用 SHA256SUMS 的小写、定宽十六进制格式。
pub(crate) fn finish_sha256(hash: Sha256) -> String {
    use std::fmt::Write;
    let mut hex = String::with_capacity(64);
    for byte in hash.finalize() {
        write!(&mut hex, "{byte:02x}").expect("写入字符串不会失败");
    }
    hex
}
pub fn verify_metadata(
    public_key: &str,
    checksums: &[u8],
    signature: &[u8],
    manifest: &[u8],
    version: &str,
) -> Result<Release> {
    let signed_files = [checksums.to_vec(), signature.to_vec(), manifest.to_vec()];
    let public = minisign_verify::PublicKey::decode(public_key)
        .map_err(|_| "更新公钥无效，请联系项目维护者。")?;
    let signature = std::str::from_utf8(signature)
        .ok()
        .and_then(|s| minisign_verify::Signature::decode(s).ok())
        .ok_or("更新签名缺失或格式错误，不能安装。")?;
    public
        .verify(checksums, &signature, false)
        .map_err(|_| "更新签名验证失败，不能安装。请更换下载线路重试。")?;
    let mut entries = HashMap::new();
    for line in std::str::from_utf8(checksums)
        .map_err(|_| "更新校验清单格式错误。")?
        .lines()
    {
        let (hash, name) = line.split_once("  ").ok_or("更新校验清单格式错误。")?;
        if hash.len() != 64
            || !hash.bytes().all(|c| c.is_ascii_hexdigit())
            || entries.insert(name, hash.to_ascii_lowercase()).is_some()
        {
            return Err("更新校验清单存在无效或重复条目。".into());
        }
    }
    if entries.get("release-manifest.json") != Some(&sha256(manifest)) {
        return Err("更新说明校验失败，不能安装。".into());
    }
    let manifest: Manifest =
        serde_json::from_slice(manifest).map_err(|_| "更新说明不是有效的 JSON 文件。")?;
    manifest.version()?;
    if manifest.version != version || !manifest.artifacts.contains(&manifest.installer()) {
        return Err("更新资产与版本不匹配。".into());
    }
    let hash = entries
        .get(manifest.installer().as_str())
        .ok_or("更新校验清单缺少安装器。")?
        .clone();
    Ok(Release {
        manifest,
        hash,
        store: None,
        download_name: None,
        signed_files,
    })
}

pub fn client() -> Result<Client> {
    Client::builder()
        .user_agent(concat!("QuickPhrase/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(30))
        .https_only(true)
        .redirect(reqwest::redirect::Policy::limited(5))
        .build()
        .map_err(|_| "无法创建更新网络连接。".into())
}
fn network_error(e: reqwest::Error) -> String {
    if e.is_timeout() {
        "更新连接超时，请切换线路后重试。".into()
    } else {
        "更新连接失败，请检查网络或切换下载线路。".into()
    }
}
pub async fn bytes(client: &Client, url: &str, limit: usize) -> Result<Vec<u8>> {
    let response = client
        .get(url)
        .timeout(Duration::from_secs(45))
        .send()
        .await
        .map_err(network_error)?;
    if !response.status().is_success() {
        return Err(format!(
            "更新文件无法获取（HTTP {}），请切换线路重试；旧版可能尚未提供更新签名。",
            response.status().as_u16()
        ));
    }
    let mut chunks = response.bytes_stream();
    let mut result = Vec::new();
    while let Some(chunk) = chunks.next().await {
        let chunk = chunk.map_err(network_error)?;
        if result.len() + chunk.len() > limit {
            return Err("更新信息过大，已停止读取。".into());
        }
        result.extend_from_slice(&chunk);
    }
    Ok(result)
}
pub async fn check(
    config: &Config,
    current: &str,
    source: &mut &'static str,
) -> Result<Option<Release>> {
    check_using(config, current, config.channel.key(), source, || {
        check_github(config, current)
    })
    .await
}
async fn store_promotion(
    endpoint: store::Endpoint<'_>,
    current: &Version,
    key: &str,
) -> std::result::Result<Option<Release>, store::Failure> {
    match store::release(
        endpoint,
        Channel::Stable,
        store::Query::NewerThan(current.clone()),
        key,
    )
    .await
    {
        Ok(candidate) => Ok(candidate),
        // 新工具尚未上架正式版时继续查 Beta。签名材料缺失等其他错误必须报告。
        Err(error) if error.latest_missing => Ok(None),
        Err(error) => Err(error),
    }
}

pub async fn probe(config: &Config) -> Result<String> {
    let mut source = "";
    check_using(
        config,
        "0.0.0",
        config.channel.key(),
        &mut source,
        || async { Err("工具商店连接失败，请检查内外网地址。".into()) },
    )
    .await?;
    Ok(source.into())
}

async fn check_using<F, Fut>(
    config: &Config,
    current: &str,
    key: &str,
    source: &mut &'static str,
    fallback: F,
) -> Result<Option<Release>>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<Option<Release>>>,
{
    let installed = Version::parse(current).map_err(|_| "当前应用版本无效。")?;
    let mut unavailable = "Beta 更新需要工具商店地址。".to_string();
    for endpoint in config.stores() {
        *source = if endpoint.local {
            "工具商店 · 局域网"
        } else {
            "工具商店 · 外网"
        };
        // 同一次检查优先在同一入口完成转正与 Beta 查询，换网时重新核对正式版本。
        if config.channel == Channel::Beta && Channel::Beta.accepts(&installed) {
            match store_promotion(endpoint, &installed, PUBLIC_KEY).await {
                Ok(Some(release)) => return Ok(Some(release)),
                Ok(None) => {}
                Err(error) if error.retryable => {
                    unavailable = error.message;
                    continue;
                }
                Err(error) => return Err(error.message),
            }
        }
        match store::release(
            endpoint,
            config.channel,
            store::Query::NewerThan(installed.clone()),
            key,
        )
        .await
        {
            Ok(candidate) => return Ok(candidate),
            Err(error) if error.retryable => unavailable = error.message,
            Err(error) => return Err(error.message),
        }
    }
    if config.channel == Channel::Beta {
        return Err(unavailable);
    }
    *source = match config.route.as_str() {
        "direct" => "GitHub 直连",
        "backup" => "GitHub · 备用代理",
        "custom" => "GitHub · 自定义代理",
        _ => "GitHub · 默认代理",
    };
    fallback().await
}
async fn check_github(config: &Config, current: &str) -> Result<Option<Release>> {
    let client = client()?;
    let discovery = bytes(
        &client,
        &config.url(&format!("{RELEASES}/latest/download/release-manifest.json"))?,
        512 * 1024,
    )
    .await?;
    let candidate: Manifest = serde_json::from_slice(&discovery)
        .map_err(|_| "更新线路返回了无效内容，请切换线路重试。")?;
    let current = Version::parse(current).map_err(|_| "当前应用版本无效。")?;
    if candidate.release_channel != "stable" {
        return Err("官方线路只支持正式版。".into());
    }
    if candidate.version()? <= current {
        return Ok(None);
    }
    fixed_release(&client, config, &candidate.version)
        .await
        .map(Some)
}
pub async fn fixed_release(client: &Client, config: &Config, version: &str) -> Result<Release> {
    let v = Version::parse(version).map_err(|_| "更新版本号无效。")?;
    if config.channel != Channel::Stable || !v.pre.is_empty() || !v.build.is_empty() {
        return Err("只能下载正式版本。".into());
    }
    let base = format!("{RELEASES}/download/v{version}");
    let sums = bytes(
        client,
        &config.url(&format!("{base}/SHA256SUMS.txt"))?,
        32 * 1024,
    )
    .await?;
    let signature = bytes(
        client,
        &config.url(&format!("{base}/SHA256SUMS.txt.minisig"))?,
        4096,
    )
    .await?;
    let manifest = bytes(
        client,
        &config.url(&format!("{base}/release-manifest.json"))?,
        512 * 1024,
    )
    .await?;
    verify_metadata(PUBLIC_KEY, &sums, &signature, &manifest, version)
}
/// Beta 的发现、复查和安装器仅使用已配置的商店入口，包括优先转正时的正式安装包。
fn check_origin(config: &Config, release: &Release) -> Result<Channel> {
    let version = release.manifest.version()?;
    let channel = if Channel::Stable.accepts(&version) {
        Channel::Stable
    } else {
        Channel::Beta
    };
    if (config.channel == Channel::Stable && channel != Channel::Stable)
        || (config.channel == Channel::Beta && release.store.is_none())
        || release
            .store
            .as_deref()
            .is_some_and(|root| !config.stores().any(|endpoint| endpoint.root == root))
    {
        return Err("更新来源或通道已变化，请重新检查。".into());
    }
    Ok(channel)
}
pub async fn download(
    config: &Config,
    release: &mut Release,
    directory: &Path,
    cancel: &CancellationToken,
    mut progress: impl FnMut(u64, Option<u64>),
) -> Result<std::path::PathBuf> {
    check_origin(config, release)?;
    let path = directory.join(release.manifest.installer());
    while let Some(root) = &release.store {
        let endpoint = store::Endpoint {
            root,
            local: root == &config.store_url,
        };
        match store::download(endpoint, release, &path, cancel, &mut progress).await {
            Ok(()) => {
                if let Some(name) = &release.download_name {
                    let named = directory.join(name);
                    if named != path {
                        tokio::fs::rename(&path, &named)
                            .await
                            .map_err(|_| "无法保存已验证的更新安装包。")?;
                    }
                    return Ok(named);
                }
                return Ok(path);
            }
            Err(error) if error.retryable && !cancel.is_cancelled() => {
                // 每次切换重新验签整套固定版本材料，丢弃原入口的不完整文件。
                *release = tokio::select! {
                    biased;
                    _ = cancel.cancelled() => return Err("下载已取消。".into()),
                    result = next_source(config, release, error.message) => result?,
                };
                progress(0, None);
            }
            Err(error) => return Err(error.message),
        }
    }
    let client = client()?;
    let original = format!(
        "{RELEASES}/download/v{}/{}",
        release.manifest.version,
        release.manifest.installer()
    );
    let request = client.get(config.url(&original)?).send();
    let response = tokio::select! { biased; _ = cancel.cancelled() => return Err("下载已取消。".into()), response = request => response }
        .map_err(network_error)?
        .error_for_status()
        .map_err(network_error)?;
    save_download(response, &path, cancel, &release.hash, &mut progress).await?;
    Ok(path)
}

pub async fn refresh(config: &Config, release: &Release) -> Result<Release> {
    fixed_from(config, release, release.store.as_deref()).await
}

async fn next_source(config: &Config, release: &Release, error: String) -> Result<Release> {
    let external = (release.store.as_ref() == Some(&config.store_url)
        && !config.external_store_url.is_empty())
    .then_some(config.external_store_url.as_str());
    if external.is_none() && config.channel == Channel::Beta {
        return Err(error);
    }
    fixed_from(config, release, external).await
}

async fn fixed_from(config: &Config, release: &Release, first: Option<&str>) -> Result<Release> {
    let channel = check_origin(config, release)?;
    let version = &release.manifest.version;
    let mut verified = None;
    if let Some(first) = first {
        for endpoint in config
            .stores()
            .skip_while(|endpoint| endpoint.root != first)
        {
            match store::release(
                endpoint,
                channel,
                store::Query::Fixed(version),
                channel.key(),
            )
            .await
            {
                Ok(Some(candidate)) => {
                    verified = Some(candidate);
                    break;
                }
                Ok(None) => return Err("商店未返回指定版本。".into()),
                Err(error)
                    if error.retryable
                        && (endpoint.local && !config.external_store_url.is_empty()
                            || config.channel == Channel::Stable) =>
                {
                    continue
                }
                Err(error) => return Err(error.message),
            }
        }
    }
    let verified = match verified {
        Some(candidate) => candidate,
        None if config.channel == Channel::Stable => {
            fixed_release(&client()?, config, version).await?
        }
        None => return Err("Beta 更新仅支持工具商店。".into()),
    };
    if verified.hash != release.hash || verified.signed_files != release.signed_files {
        return Err("同版本的签名材料或安装器已变化，请重新检查更新。".into());
    }
    Ok(verified)
}

/// 响应读取与落盘共用实现，网络验收与故障测试均经过实际流式校验。
async fn save_download(
    response: reqwest::Response,
    path: &Path,
    cancel: &CancellationToken,
    expected: &str,
    progress: &mut impl FnMut(u64, Option<u64>),
) -> Result<()> {
    let total = response.content_length();
    if total.is_some_and(|n| n > MAX_INSTALLER) {
        return Err("更新安装包过大，已停止下载。".into());
    }
    let mut file = tokio::fs::File::create(path)
        .await
        .map_err(|_| "无法创建更新临时文件，请检查磁盘空间和权限。")?;
    let mut chunks = response.bytes_stream();
    let mut done = 0;
    let mut hash = Sha256::new();
    while let Some(chunk) = tokio::select! { biased; _ = cancel.cancelled() => {
        // 等待已提交的异步写入结束再关闭句柄，Windows 才能可靠清理半份文件。
        let _ = file.flush().await;
        return Err("下载已取消。".into());
    }, next = chunks.next() => next }
    {
        let chunk = chunk.map_err(network_error)?;
        done += chunk.len() as u64;
        if done > MAX_INSTALLER {
            return Err("更新安装包过大，已停止下载。".into());
        }
        file.write_all(&chunk)
            .await
            .map_err(|_| "更新文件写入失败，请检查磁盘空间。")?;
        hash.update(&chunk);
        progress(done, total);
    }
    file.flush().await.map_err(|_| "更新文件保存失败。")?;
    file.sync_all().await.map_err(|_| "更新文件保存失败。")?;
    if cancel.is_cancelled() {
        return Err("下载已取消。".into());
    }
    if finish_sha256(hash) != expected {
        return Err("安装包校验失败，已拒绝安装。请切换线路重新下载。".into());
    }
    Ok(())
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    pub(crate) fn fixture() -> (String, Vec<u8>, Vec<u8>, Vec<u8>) {
        let pair = minisign::KeyPair::generate_unencrypted_keypair(minisign::KeyAlgorithm::Ed25519)
            .unwrap();
        let manifest = serde_json::to_vec(&Manifest {
            version: "1.2.3".into(),
            rid: "win-x64".into(),
            release_channel: "stable".into(),
            artifacts: vec!["QuickPhrase-Setup-1.2.3-x64.exe".into()],
            notes: "新版说明".into(),
        })
        .unwrap();
        let sums = format!(
            "{}  release-manifest.json\n{}  QuickPhrase-Setup-1.2.3-x64.exe\n",
            sha256(&manifest),
            sha256(b"installer")
        )
        .into_bytes();
        let signature = minisign::sign(
            Some(&pair.pk),
            &pair.sk,
            std::io::Cursor::new(&sums),
            None,
            None,
        )
        .unwrap()
        .to_string()
        .into_bytes();
        (
            pair.pk.to_box().unwrap().to_string(),
            sums,
            signature,
            manifest,
        )
    }
    #[test]
    fn proxy_routes_normalize_and_reject_unsafe_urls() {
        let origin = format!("{RELEASES}/latest/download/release-manifest.json");
        for (route, prefix) in [
            ("default", "https://gh-proxy.com/"),
            ("backup", "https://ghfast.top/"),
            ("direct", ""),
            ("custom", "https://example.com/prefix/"),
        ] {
            let config = Config {
                route: route.into(),
                custom_proxy: " https://example.com/prefix ".into(),
                ..Config::default()
            };
            assert_eq!(config.url(&origin).unwrap(), format!("{prefix}{origin}"));
        }
        for address in [
            "http://example.com",
            "https://user:pass@example.com",
            "https://example.com/?token=x",
            "https://example.com/#x",
            "not a url",
            "",
        ] {
            assert!(Config {
                route: "custom".into(),
                custom_proxy: address.into(),
                ..Config::default()
            }
            .normalize()
            .is_err());
        }
        assert!(Config::default()
            .url("https://github.com/attacker/release")
            .is_err());
    }
    #[tokio::test]
    async fn old_store_settings_migrate_and_explicit_opt_out_survives() {
        let config: Config =
            serde_json::from_str(r#"{"storeUrl":"http://office/store/","automatic":false}"#)
                .unwrap();
        let mut config = config.normalize().unwrap();
        assert_eq!(config.store_url, "http://office/store");
        assert_eq!(config.external_store_url, "https://ugd.linyue.vip");
        assert!(!config.automatic);
        config.external_store_url.clear();
        let saved: Config = serde_json::from_value(serde_json::to_value(&config).unwrap()).unwrap();
        assert_eq!(saved.normalize().unwrap(), config);
        config.channel = Channel::Beta;
        config.store_url.clear();
        assert!(probe(&config).await.is_err());
        assert!(config.normalize().is_err());
    }
    #[tokio::test]
    async fn store_is_authoritative_and_fallback_is_restricted() {
        use std::io::{BufRead, Write};
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        fn serve(
            status: u16,
            files: HashMap<String, Vec<u8>>,
            requests: usize,
        ) -> (String, std::thread::JoinHandle<()>) {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}/prefix", listener.local_addr().unwrap());
            let worker = std::thread::spawn(move || {
                for _ in 0..requests {
                    let (mut stream, _) = listener.accept().unwrap();
                    stream
                        .set_read_timeout(Some(Duration::from_secs(5)))
                        .unwrap();
                    let mut reader = std::io::BufReader::new(stream.try_clone().unwrap());
                    let mut request = String::new();
                    reader.read_line(&mut request).unwrap();
                    loop {
                        let mut line = String::new();
                        reader.read_line(&mut line).unwrap();
                        if line == "\r\n" || line.is_empty() {
                            break;
                        }
                    }
                    let path = request.split_whitespace().nth(1).unwrap();
                    let body = files
                        .get(path)
                        .cloned()
                        .unwrap_or_else(|| b"invalid".to_vec());
                    write!(
                        stream,
                        "HTTP/1.1 {status} Test\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    )
                    .unwrap();
                    stream.write_all(&body).unwrap();
                }
            });
            (url, worker)
        }
        let (key, sums, signature, manifest) = fixture();
        let metadata = serde_json::to_vec(&serde_json::json!({"app_id":"quickphrase","version":"1.2.3","platform":"windows","arch":"x64","installer":{"name":"QuickPhrase-Setup-1.2.3-x64.exe","url":"./1.2.3/QuickPhrase-Setup-1.2.3-x64.exe","size":9,"sha256":sha256(b"installer")},"verification":{"type":"minisign-sha256sums","files":[{"name":"SHA256SUMS.txt","url":"./1.2.3/SHA256SUMS.txt"},{"name":"SHA256SUMS.txt.minisig","url":"./1.2.3/SHA256SUMS.txt.minisig"},{"name":"release-manifest.json","url":"./1.2.3/release-manifest.json"}]}})).unwrap();
        let prefix = "/prefix/api/updates/v1/quickphrase/";
        for status in [404, 503] {
            let (url, worker) = serve(status, HashMap::new(), 1);
            let config = Config {
                channel: Channel::Beta,
                store_url: url,
                external_store_url: String::new(),
                ..Config::default()
            };
            let mut source = "";
            assert!(check_using(&config, "1.0.0", &key, &mut source, || async {
                panic!("Beta 不得回退官方")
            })
            .await
            .is_err());
            assert_eq!(source, "工具商店 · 局域网");
            worker.join().unwrap();
        }
        let files = HashMap::from([
            (
                format!("{prefix}latest?platform=windows&arch=x64"),
                metadata,
            ),
            (format!("{prefix}1.2.3/SHA256SUMS.txt"), sums),
            (format!("{prefix}1.2.3/SHA256SUMS.txt.minisig"), signature),
            (format!("{prefix}1.2.3/release-manifest.json"), manifest),
        ]);
        let (lan, local_worker) = serve(503, HashMap::new(), 1);
        let (external, external_worker) = serve(200, files.clone(), 4);
        // 两个回环服务模拟内外入口，生产配置另行强制外网 TLS。
        let routes = Config {
            store_url: lan,
            external_store_url: external.clone(),
            ..Config::default()
        };
        let mut source = "";
        let offer = check_using(&routes, "1.0.0", &key, &mut source, || async {
            panic!("外网商店可用")
        })
        .await
        .unwrap()
        .unwrap();
        assert_eq!(offer.store, Some(external));
        assert_eq!(source, "工具商店 · 外网");
        local_worker.join().unwrap();
        external_worker.join().unwrap();
        assert!(routes.normalize().is_err());
        for (current, promote) in [("1.2.3-beta.2", true), ("1.2.4-beta.1", false)] {
            let (url, worker) = serve(200, files.clone(), if promote { 4 } else { 1 });
            let release = store_promotion(
                store::Endpoint {
                    root: &url,
                    local: true,
                },
                &Version::parse(current).unwrap(),
                &key,
            )
            .await
            .unwrap();
            assert_eq!(release.is_some(), promote);
            if let Some(mut stable) = release {
                let config = Config {
                    channel: Channel::Beta,
                    store_url: url,
                    external_store_url: String::new(),
                    ..Config::default()
                };
                assert_eq!(check_origin(&config, &stable).unwrap(), Channel::Stable);
                stable.store = None;
                assert!(check_origin(&config, &stable).is_err());
            }
            worker.join().unwrap();
        }
        for current in ["1.0.0", "1.2.3", "2.0.0"] {
            let (url, worker) = serve(200, files.clone(), if current == "1.0.0" { 4 } else { 1 });
            let config = Config {
                store_url: url,
                external_store_url: String::new(),
                ..Default::default()
            };
            let result = check_using(&config, current, &key, &mut "", || async {
                panic!("有效商店响应不得查询官方")
            })
            .await
            .unwrap();
            assert_eq!(result.is_some(), current == "1.0.0");
            worker.join().unwrap();
        }
        for (status, fallback_allowed) in [(403, false), (404, false), (200, false), (503, true)] {
            let (url, worker) = serve(status, HashMap::new(), 1);
            let count = Arc::new(AtomicUsize::new(0));
            let captured = count.clone();
            let result = check_using(
                &Config {
                    store_url: url,
                    external_store_url: String::new(),
                    ..Default::default()
                },
                "1.0.0",
                &key,
                &mut "",
                || async move {
                    captured.fetch_add(1, Ordering::SeqCst);
                    Ok(None)
                },
            )
            .await;
            assert_eq!(count.load(Ordering::SeqCst), usize::from(fallback_allowed));
            assert_eq!(result.is_ok(), fallback_allowed);
            worker.join().unwrap();
        }
        let (url, worker) = serve(200, files, 4);
        assert!(check_using(
            &Config {
                store_url: url,
                external_store_url: String::new(),
                ..Default::default()
            },
            "1.0.0",
            PUBLIC_KEY,
            &mut "",
            || async { panic!("验签失败不能回退") }
        )
        .await
        .is_err());
        worker.join().unwrap();
    }
    #[test]
    fn signature_authenticates_both_manifest_and_installer() {
        let (key, sums, sig, manifest) = fixture();
        let release = verify_metadata(&key, &sums, &sig, &manifest, "1.2.3").unwrap();
        assert_eq!(release.hash, sha256(b"installer"));
        assert_eq!(release.manifest.notes, "新版说明");
        assert!(verify_metadata(&key, &sums, b"", &manifest, "1.2.3").is_err());
        let wrong_key = fixture().0;
        assert!(verify_metadata(&wrong_key, &sums, &sig, &manifest, "1.2.3").is_err());
        let forged_sums = String::from_utf8(sums.clone())
            .unwrap()
            .replace(&sha256(b"installer"), &sha256(b"evil installer"));
        assert!(verify_metadata(&key, forged_sums.as_bytes(), &sig, &manifest, "1.2.3").is_err());
        let mut bad_signature = sig.clone();
        bad_signature[50] ^= 1;
        assert!(verify_metadata(&key, &sums, &bad_signature, &manifest, "1.2.3").is_err());
        assert!(verify_metadata(&key, &sums, &sig, b"forged manifest", "1.2.3").is_err());
        assert!(verify_metadata(&key, &sums, &sig, &manifest, "1.2.4").is_err());
    }
    #[test]
    fn beta_is_store_only_and_never_crosses_stable_trust() {
        let mut config = Config {
            channel: Channel::Beta,
            ..Config::default()
        };
        assert!(config.url(RELEASES).is_err());
        config.store_url.clear();
        assert!(config.clone().normalize().is_ok());
        config.external_store_url.clear();
        assert!(config.normalize().is_err());
        assert_ne!(Channel::Beta.key(), Channel::Stable.key());
        for text in [
            "1.0.0",
            "1.0.0-rc.1",
            "1.0.0-beta.0",
            "1.0.0-beta.1+rev",
            "1.0.0-beta.1.2",
        ] {
            assert!(!Channel::Beta.accepts(&Version::parse(text).unwrap()));
        }
        let beta = Version::parse("1.0.0-beta.10").unwrap();
        assert!(Channel::Beta.accepts(&beta));
        assert!(!Channel::Stable.accepts(&beta));
        assert!(beta > Version::parse("1.0.0-beta.2").unwrap());
    }
    #[test]
    fn semver_filters_prerelease_platform_and_lexical_order() {
        let mut m: Manifest = serde_json::from_slice(&fixture().3).unwrap();
        m.version = "0.10.0".into();
        assert!(m.version().unwrap() > Version::parse("0.9.9").unwrap());
        assert!(Version::parse("1.0.0").unwrap() > Version::parse("1.0.0-rc.1").unwrap());
        for version in ["1.2.3-rc.1", "1.2.3+build", "../outside", "v1.2.3"] {
            m.version = version.into();
            assert!(m.version().is_err());
        }
        m.version = "1.2.3".into();
        m.rid = "linux-x64".into();
        assert!(m.version().is_err());
        m.rid = "win-x64".into();
        m.release_channel = "prerelease".into();
        assert!(m.version().is_err());
    }
    #[test]
    fn embedded_public_key_is_valid() {
        minisign_verify::PublicKey::decode(PUBLIC_KEY).unwrap();
    }

    fn server(
        body: &'static [u8],
        declared: usize,
        delay: u64,
    ) -> (String, std::thread::JoinHandle<()>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let thread = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let _ = socket.read(&mut [0; 4096]);
            write!(
                socket,
                "HTTP/1.1 200 OK\r\nContent-Length: {declared}\r\nConnection: close\r\n\r\n"
            )
            .unwrap();
            socket.flush().unwrap();
            std::thread::sleep(Duration::from_millis(delay));
            let _ = socket.write_all(body);
        });
        (url, thread)
    }
    #[tokio::test]
    async fn store_download_keeps_transport_failures_separate_from_integrity_and_cancel() {
        let (key, sums, signature, manifest) = fixture();
        let release = verify_metadata(&key, &sums, &signature, &manifest, "1.2.3").unwrap();
        for (body, declared, retryable) in [
            (&b"installer"[..], 9, None),
            (&b"evil"[..], 4, Some(false)),
            (&b"cut"[..], 99, Some(true)),
        ] {
            let (url, worker) = server(body, declared, 10);
            let directory = tempfile::tempdir().unwrap();
            let result = store::download(
                store::Endpoint {
                    root: &url,
                    local: true,
                },
                &release,
                &directory.path().join("setup.exe"),
                &CancellationToken::new(),
                &mut |_, _| {},
            )
            .await;
            if let Some(retryable) = retryable {
                assert_eq!(result.err().unwrap().retryable, retryable);
            } else {
                assert!(result.is_ok());
            }
            worker.join().unwrap();
        }
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let cancel = CancellationToken::new();
        cancel.cancel();
        let directory = tempfile::tempdir().unwrap();
        let error = store::download(
            store::Endpoint {
                root: &format!("http://{}", listener.local_addr().unwrap()),
                local: true,
            },
            &release,
            &directory.path().join("setup.exe"),
            &cancel,
            &mut |_, _| {},
        )
        .await
        .err()
        .unwrap();
        assert!(!error.retryable);
        assert!(error.message.contains("已取消"));
        assert_eq!(
            listener.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
    }
    #[tokio::test]
    async fn stream_download_checks_bytes_cancellation_truncation_and_disk_error() {
        for (body, declared, cancelled, expected_error) in [
            (&b"installer"[..], 9, false, ""),
            (&b"evil"[..], 4, false, "校验失败"),
            (&b"cut"[..], 99, false, "连接失败"),
            (&b"installer"[..], 9, true, "已取消"),
        ] {
            let (url, thread) = server(body, declared, 20);
            let response = Client::new().get(url).send().await.unwrap();
            let temp = tempfile::tempdir().unwrap();
            let output = temp.path().join("setup.exe");
            let cancel = CancellationToken::new();
            if cancelled {
                cancel.cancel();
            }
            let mut progress = Vec::new();
            let result = save_download(
                response,
                &output,
                &cancel,
                &sha256(b"installer"),
                &mut |done, _| progress.push(done),
            )
            .await;
            if expected_error.is_empty() {
                assert!(result.is_ok());
                assert_eq!(progress.last(), Some(&9));
            } else {
                assert!(result.unwrap_err().contains(expected_error));
            }
            thread.join().unwrap();
            drop(temp);
            assert!(!output.exists());
        }
        let (url, thread) = server(b"installer", 9, 0);
        let response = Client::new().get(url).send().await.unwrap();
        let dir = tempfile::tempdir().unwrap();
        let error = save_download(
            response,
            dir.path(),
            &CancellationToken::new(),
            &sha256(b"installer"),
            &mut |_, _| {},
        )
        .await
        .unwrap_err();
        assert!(error.contains("创建更新临时文件"));
        thread.join().unwrap();
    }
    #[tokio::test]
    async fn metadata_limits_and_timeout_do_not_accept_partial_or_html_response() {
        let (url, thread) = server(b"too large", 9, 0);
        assert!(bytes(&Client::new(), &url, 2)
            .await
            .unwrap_err()
            .contains("过大"));
        thread.join().unwrap();
        let (url, thread) = server(b"<html>proxy error</html>", 24, 0);
        let html = bytes(&Client::new(), &url, 100).await.unwrap();
        assert!(serde_json::from_slice::<Manifest>(&html).is_err());
        thread.join().unwrap();
        let (url, thread) = server(b"delay", 5, 100);
        let client = Client::builder()
            .read_timeout(Duration::from_millis(20))
            .build()
            .unwrap();
        assert!(bytes(&client, &url, 100)
            .await
            .unwrap_err()
            .contains("超时"));
        thread.join().unwrap();
    }
}
