//! 重启交接后禁止开始新操作。数据目录迁移还要求已有异步任务全部完成。
use std::sync::Mutex;

static ACTIVITY: Mutex<(usize, bool)> = Mutex::new((0, false));
fn enter(state: &mut (usize, bool)) -> Result<(), String> {
    if state.1 {
        return Err("正在退出并安装更新，请稍候。".into());
    }
    state.0 += 1;
    Ok(())
}
fn begin_install(state: &mut (usize, bool), require_idle: bool) -> Result<(), String> {
    if state.1 {
        return Err("正在退出并重启闪语，请稍候。".into());
    }
    if require_idle && state.0 != 0 {
        return Err("请等待发送、导入导出和文件传输完成。".into());
    }
    state.1 = true;
    Ok(())
}
pub struct Activity;
impl Activity {
    pub fn enter() -> Result<Self, String> {
        let mut state = ACTIVITY.lock().unwrap();
        enter(&mut state)?;
        Ok(Self)
    }
}
impl Drop for Activity {
    fn drop(&mut self) {
        ACTIVITY.lock().unwrap().0 -= 1;
    }
}
/// 安装启动失败时自动恢复操作；成功后保留排他状态直到进程退出。
pub struct InstallHandoff(bool);
impl InstallHandoff {
    pub fn begin() -> Result<Self, String> {
        Self::acquire(true)
    }
    /// 点击立即更新已经授权退出，允许已有操作进入正常退出流程。
    pub fn begin_update() -> Result<Self, String> {
        Self::acquire(false)
    }
    fn acquire(require_idle: bool) -> Result<Self, String> {
        let mut state = ACTIVITY.lock().unwrap();
        begin_install(&mut state, require_idle)?;
        Ok(Self(false))
    }
    pub fn commit(mut self) {
        self.0 = true;
    }
}
impl Drop for InstallHandoff {
    fn drop(&mut self) {
        if !self.0 {
            ACTIVITY.lock().unwrap().1 = false;
        }
    }
}
pub fn ensure_idle() -> Result<(), String> {
    if ACTIVITY.lock().unwrap().1 {
        Err("正在退出并安装更新，请稍候。".into())
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn either_operation_or_installer_wins_exclusively() {
        let mut state = (0, false);
        enter(&mut state).unwrap();
        assert!(begin_install(&mut state, true).is_err());
        assert_eq!(state, (1, false));
        begin_install(&mut state, false).unwrap();
        assert!(enter(&mut state).is_err());
        assert!(begin_install(&mut state, false).is_err());
        assert_eq!(state, (1, true));
        state.0 -= 1;
        state.1 = false;
        begin_install(&mut state, true).unwrap();
        state.1 = false;
        enter(&mut state).unwrap();
    }
}
