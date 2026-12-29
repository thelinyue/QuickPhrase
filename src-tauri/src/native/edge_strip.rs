//! 独立边条只占 2 DIP，额外的悬停范围由后台读取屏幕坐标，点击仍交给下层应用。
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use windows::{
    core::w,
    Win32::{
        Foundation::*, Graphics::Gdi::*, System::LibraryLoader::GetModuleHandleW,
        UI::WindowsAndMessaging::*,
    },
};

// 每个进程只有一个主窗口。创建、绘制和销毁都在 UI 线程，后台仅检查可见性和消费点击。
static HANDLE: AtomicIsize = AtomicIsize::new(0);
static CLICKED: AtomicBool = AtomicBool::new(false);
fn handle() -> HWND {
    HWND(HANDLE.load(Ordering::Acquire) as _)
}
pub(super) fn clicked() -> bool {
    CLICKED.swap(false, Ordering::AcqRel)
}
pub(super) unsafe fn visible() -> bool {
    IsWindowVisible(handle()).as_bool()
}
unsafe extern "system" fn procedure(window: HWND, message: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    match message {
        WM_MOUSEACTIVATE => return LRESULT(MA_NOACTIVATE as isize),
        WM_LBUTTONDOWN => CLICKED.store(true, Ordering::Release),
        WM_PAINT => {
            let mut paint = PAINTSTRUCT::default();
            let dc = BeginPaint(window, &mut paint);
            let color = COLORREF(GetWindowLongPtrW(window, GWLP_USERDATA) as u32);
            SetDCBrushColor(dc, color);
            FillRect(dc, &paint.rcPaint, HBRUSH(GetStockObject(DC_BRUSH).0));
            let _ = EndPaint(window, &paint);
        }
        WM_NCDESTROY => {
            HANDLE.store(0, Ordering::Release);
            CLICKED.store(false, Ordering::Release);
            return DefWindowProcW(window, message, wp, lp);
        }
        _ => return DefWindowProcW(window, message, wp, lp),
    }
    LRESULT(0)
}

pub(super) unsafe fn remove() {
    let window = handle();
    if !window.is_invalid() {
        let _ = DestroyWindow(window);
    }
}

pub(super) unsafe fn show(rect: RECT, color: u32, hover: bool) -> windows::core::Result<()> {
    let mut window = handle();
    if window.is_invalid() {
        let instance = GetModuleHandleW(None)?.into();
        let class = WNDCLASSW {
            lpfnWndProc: Some(procedure),
            hInstance: instance,
            hCursor: LoadCursorW(None, IDC_HAND)?,
            lpszClassName: w!("QuickPhraseEdgeStrip"),
            ..Default::default()
        };
        if RegisterClassW(&class) == 0 && GetLastError() != ERROR_CLASS_ALREADY_EXISTS {
            return Err(windows::core::Error::from_thread());
        }
        window = CreateWindowExW(
            WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_LAYERED | WS_EX_TOPMOST,
            class.lpszClassName,
            w!(""),
            WS_POPUP,
            rect.left,
            rect.top,
            rect.right - rect.left,
            rect.bottom - rect.top,
            None,
            None,
            Some(instance),
            None,
        )?;
        HANDLE.store(window.0 as isize, Ordering::Release);
    }
    SetWindowLongPtrW(window, GWLP_USERDATA, color as isize);
    SetLayeredWindowAttributes(
        window,
        COLORREF(0),
        if hover { 255 } else { 166 },
        LWA_ALPHA,
    )?;
    SetWindowPos(
        window,
        Some(HWND_TOPMOST),
        rect.left,
        rect.top,
        rect.right - rect.left,
        rect.bottom - rect.top,
        SWP_NOACTIVATE | SWP_SHOWWINDOW,
    )?;
    let _ = InvalidateRect(Some(window), None, false);
    if !visible() {
        return Err(windows::core::Error::from_thread());
    }
    Ok(())
}
