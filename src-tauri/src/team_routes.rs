//! 账号、资料库和缓存始终以原服务地址标识。只在发送 HTTP 请求前选择已核验的入口。
use super::*;
use ring::signature::{UnparsedPublicKey, ED25519};
use std::time::Instant;
use tokio::sync::Notify;

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Binding {
    pub address: String,
    key: [u8; 32],
}

#[derive(Deserialize)]
struct Proof {
    key: [u8; 32],
    signature: Vec<u8>,
}

impl Proof {
    fn verify(self, nonce: uuid::Uuid) -> Result<[u8; 32]> {
        let message = format!("quickphrase-hub/identity/v1/{nonce}");
        UnparsedPublicKey::new(&ED25519, self.key)
            .verify(message.as_bytes(), &self.signature)
            .map_err(|_| "闪云身份签名无效，请检查服务地址。".to_owned())?;
        Ok(self.key)
    }
}

fn external(server: &str, value: &str) -> Result<String> {
    let url = normalize_server(value)?;
    if !url.starts_with("https://") {
        return Err("外网地址必须使用 HTTPS。".into());
    }
    if url == server {
        return Err("外网地址与服务地址相同，请留空或填写另一个入口。".into());
    }
    Ok(url)
}

const CERTIFICATE_ERROR: &str = "证书验证失败，请检查域名和证书。";

fn network_error(error: &reqwest::Error) -> &'static str {
    use std::error::Error;
    let mut source = error.source();
    while let Some(cause) = source {
        if cause.to_string().to_lowercase().contains("certificate") {
            return CERTIFICATE_ERROR;
        }
        source = cause.source();
    }
    if error.is_timeout() {
        "连接超时"
    } else {
        "无法访问，请检查地址或网络。"
    }
}

async fn probe(client: &Client, address: &str, seconds: u64) -> Result<[u8; 32]> {
    let nonce = uuid::Uuid::new_v4();
    let mut response = client
        .get(format!("{address}/api/identity?nonce={nonce}"))
        .timeout(Duration::from_secs(seconds))
        .send()
        .await
        .map_err(|e| network_error(&e))?;
    if !response.status().is_success() || response.content_length().is_some_and(|len| len > 4096) {
        return Err(format!(
            "身份验证失败（HTTP {}），请检查代理或升级闪云。",
            response.status()
        ));
    }
    // 反向代理可能返回没有 Content-Length 的网页，限制匿名探测读取的总字节。
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|e| network_error(&e))? {
        if bytes.len() + chunk.len() > 4096 {
            return Err("闪云身份响应过大，请检查服务地址。".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    let proof: Proof =
        serde_json::from_slice(&bytes).map_err(|_| "请检查地址，或升级闪云以支持双地址。")?;
    proof.verify(nonce)
}

async fn verify(client: &Client, address: &str, key: [u8; 32], seconds: u64) -> Result<()> {
    if probe(client, address, seconds).await? != key {
        return Err("闪云实例不匹配，请核对两个地址。".into());
    }
    Ok(())
}

// 首次配对必须同时核实两个入口。以后启动或离线重登使用已保存的公钥验证任一入口。
async fn pair(
    client: &Client,
    server: &str,
    address: &str,
    previous: Option<&Binding>,
) -> Result<Binding> {
    let address = external(server, address)?;
    let key = match previous {
        Some(bound) => bound.key,
        None => probe(client, server, 5)
            .await
            .map_err(|e| format!("首次配置请连接首选服务。{e}"))?,
    };
    verify(client, &address, key, 5).await?;
    Ok(Binding { address, key })
}

#[derive(Default)]
struct RouteState {
    binding: Option<Binding>,
    current: Option<String>,
    primary_seen: bool,
    generation: u64,
}

#[derive(Default)]
pub(super) struct Routes {
    state: Mutex<RouteState>,
    probing: AsyncMutex<()>,
    pub changed: Notify,
}

impl Routes {
    pub fn new(binding: Option<Binding>) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(RouteState {
                binding,
                ..Default::default()
            }),
            ..Default::default()
        })
    }
    pub fn current(&self) -> Option<String> {
        self.state.lock().unwrap().current.clone()
    }
    pub fn dual(&self) -> bool {
        self.state.lock().unwrap().binding.is_some()
    }
    pub fn invalidate(&self) {
        let mut state = self.state.lock().unwrap();
        if state.binding.is_some() {
            state.current = None;
            state.primary_seen = false;
            state.generation += 1;
            self.changed.notify_one();
        }
    }
    // 网络变化、后台回切和多个窗口同时刷新时共用一次探测。锁内只复制配置，不等待网络。
    pub async fn select(&self, client: &Client, primary: &str, periodic: bool) -> Result<String> {
        let _guard = self.probing.lock().await;
        let (binding, current, seen, generation) = {
            let state = self.state.lock().unwrap();
            let Some(binding) = state.binding.clone() else {
                return Ok(primary.into());
            };
            if !periodic {
                if let Some(url) = &state.current {
                    return Ok(url.clone());
                }
            }
            (
                binding,
                state.current.clone(),
                state.primary_seen,
                state.generation,
            )
        };
        let backup = external(primary, &binding.address)?;
        let preferred = verify(client, primary, binding.key, 1).await;
        let recovering = current.as_ref() == Some(&backup) && preferred.is_ok() && !seen;
        let next = match preferred {
            Ok(()) if !recovering => Ok(primary.to_owned()),
            Err(e) if e == CERTIFICATE_ERROR => Err(e),
            result => match verify(client, &backup, binding.key, 5).await {
                Ok(()) => Ok(backup),
                Err(_) if result.is_ok() => Ok(primary.to_owned()),
                Err(e) => Err(format!(
                    "无法连接闪云。服务地址：{} 外网地址：{e}",
                    result.unwrap_err()
                )),
            },
        };
        let mut state = self.state.lock().unwrap();
        if generation != state.generation {
            return Err("网络已变化，请重试。".into());
        }
        state.primary_seen = recovering;
        state.current = next.as_ref().ok().cloned();
        if current.is_some() && current != state.current {
            self.changed.notify_one();
        }
        next
    }
}

impl Active {
    pub(super) async fn endpoint(&self, client: &Client) -> Result<String> {
        self.routes
            .select(client, &self.connection.server, false)
            .await
    }

    /// 只重试无副作用的读取。任何可能已交给服务端的写入均交回原调用者核对结果。
    pub(super) async fn send(
        &self,
        client: &Client,
        builder: reqwest::RequestBuilder,
    ) -> Result<Response> {
        let mut request = builder.build().map_err(|_| "闪云请求地址无效。")?;
        let primary = &self.connection.server;
        let suffix = request
            .url()
            .as_str()
            .strip_prefix(primary)
            .filter(|s| s.starts_with("/api/"))
            .ok_or("闪云请求与账号不匹配。")?
            .to_owned();
        let mut address = self.endpoint(client).await?;
        let mut retry = if request.method() == Method::GET {
            request.try_clone()
        } else {
            None
        };
        loop {
            *request.url_mut() =
                Url::parse(&format!("{address}{suffix}")).map_err(|_| "闪云请求地址无效。")?;
            let result = tokio::select! { biased;
                _ = self.cancel.cancelled() => return Err("账号已退出，旧请求已取消。".into()),
                result = client.execute(request) => result,
            };
            match result {
                Ok(response) => return Ok(response),
                Err(error) => {
                    let reason = network_error(&error);
                    if reason == CERTIFICATE_ERROR {
                        return Err(reason.into());
                    }
                    if self.routes.current().as_ref() == Some(&address) {
                        self.routes.invalidate();
                    }
                    if self.routes.dual() && (error.is_connect() || error.is_timeout()) {
                        if let Some(original) = retry.take() {
                            let next = self.endpoint(client).await?;
                            if next != address {
                                request = original;
                                address = next;
                                continue;
                            }
                        }
                    }
                    return Err(format!("无法连接闪云，请检查地址或网络。{reason} 写入不会自动重试，请刷新确认结果。"));
                }
            }
        }
    }
}

impl TeamClient {
    pub async fn test_addresses(
        &self,
        server: String,
        backup: String,
    ) -> Result<serde_json::Value> {
        let server = normalize_server(&server)?;
        if backup.trim().is_empty() {
            let start = Instant::now();
            let response = self
                .client
                .get(format!("{server}/health"))
                .timeout(Duration::from_secs(5))
                .send()
                .await
                .map_err(|e| network_error(&e))?;
            if !response.status().is_success()
                || response.text().await.as_deref().ok() != Some("闪语服务可用")
            {
                return Err("请检查闪云地址或反向代理。".into());
            }
            return Ok(
                serde_json::json!({"primary":format!("可连接 {} ms",start.elapsed().as_millis())}),
            );
        }
        let backup = external(&server, &backup)?;
        let test = |url: String| async move {
            let start = Instant::now();
            let result = probe(&self.client, &url, 5).await;
            let label = match &result {
                Ok(_) => format!("可连接 {} ms", start.elapsed().as_millis()),
                Err(e) => e.clone(),
            };
            (result, label)
        };
        let ((a, primary), (b, mut secondary)) = tokio::join!(test(server), test(backup));
        if let (Ok(first), Ok(second)) = (a, b) {
            if first != second {
                secondary = "两个地址指向不同闪云，请核对。".into();
            }
        }
        Ok(serde_json::json!({"primary":primary,"backup":secondary}))
    }

    pub(super) async fn login_routes(
        &self,
        server: &str,
        backup: Option<String>,
    ) -> Result<(Option<Binding>, Arc<Routes>)> {
        let saved = load_json::<Connection>(&self.dir.join("connection.json"))
            .filter(|c| c.server == server)
            .and_then(|c| c.backup);
        let binding = match backup.filter(|s| !s.trim().is_empty()) {
            None => None,
            Some(url) if saved.as_ref().is_some_and(|b| b.address == url) => saved,
            Some(url) => Some(pair(&self.client, server, &url, saved.as_ref()).await?),
        };
        let routes = Routes::new(binding.clone());
        Ok((binding, routes))
    }

    pub async fn set_backup(
        &self,
        app: &tauri::AppHandle,
        epoch: u64,
        backup: String,
    ) -> Result<()> {
        let _lock = self.login_lock.lock().await;
        let mut active = self.active()?;
        if active.epoch != epoch {
            return Err("账号已切换，请重新打开连接设置。".into());
        }
        let binding = if backup.trim().is_empty() {
            None
        } else {
            Some(
                pair(
                    &self.client,
                    &active.connection.server,
                    &backup,
                    active.connection.backup.as_ref(),
                )
                .await?,
            )
        };
        active.connection.backup = binding.clone();
        // 只有落盘成功且仍是原账号，才替换所有在途任务共享的后续路由。
        {
            let mut inner = self.inner.lock().unwrap();
            let live = inner
                .active
                .as_mut()
                .filter(|a| a.epoch == epoch)
                .ok_or("账号已切换，请重试。")?;
            save_json(&self.dir.join("connection.json"), &active.connection)?;
            live.connection = active.connection;
            let mut route = live.routes.state.lock().unwrap();
            *route = RouteState {
                binding,
                generation: route.generation + 1,
                ..Default::default()
            };
            live.routes.changed.notify_one();
        }
        self.emit(app);
        Ok(())
    }
    pub fn network_changed(&self) {
        if let Ok(active) = self.active() {
            active.routes.invalidate();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::{
        rand::SystemRandom,
        signature::{Ed25519KeyPair, KeyPair},
    };

    #[test]
    fn addresses_and_legacy_connection() {
        assert!(external("https://cloud.test", "https://CLOUD.test:443/").is_err());
        assert!(external("http://localhost", "http://cloud.test").is_err());
        assert!(external("http://localhost", "https://cloud.test/?query").is_err());
        assert_eq!(
            external("http://localhost", "https://cloud.test/proxy/").unwrap(),
            "https://cloud.test/proxy"
        );
        let legacy: Connection = serde_json::from_value(serde_json::json!({"server":"http://localhost", "partition":local::id(), "username":"user"})).unwrap();
        assert!(legacy.backup.is_none());
    }

    #[test]
    fn proof_is_bound_to_the_challenge() {
        let bytes = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).unwrap();
        let key = Ed25519KeyPair::from_pkcs8(bytes.as_ref()).unwrap();
        let nonce = uuid::Uuid::new_v4();
        let message = format!("quickphrase-hub/identity/v1/{nonce}");
        let proof = || Proof {
            key: key.public_key().as_ref().try_into().unwrap(),
            signature: key.sign(message.as_bytes()).as_ref().to_vec(),
        };
        assert!(proof().verify(nonce).is_ok());
        assert!(proof().verify(uuid::Uuid::new_v4()).is_err());
    }
}
