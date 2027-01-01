using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;
using System.Windows.Forms;

// 这是通用剪贴板验收宿主，不含产品窗口选择器或任何聊天软件的发送适配。
public static class ShanyuTestHost {
    [STAThread] public static void Main(string[] args) { var mode=args.Length>3?args[3]:"";customInput=mode.Contains("keyboard");weType=mode.Contains("wetype");Run(args[0],args[1],args.Length>2?args[2]:"WeWorkWindow",mode.Contains("ime")); }
    [DllImport("user32.dll")] static extern void NotifyWinEvent(uint eventId,IntPtr hwnd,int objectId,int childId);
    [DllImport("user32.dll",SetLastError=true)] static extern bool OpenClipboard(IntPtr window);
    [DllImport("user32.dll")] static extern bool CloseClipboard();
    [DllImport("user32.dll")] static extern int CountClipboardFormats();
    [DllImport("user32.dll")] static extern uint GetClipboardSequenceNumber();
    [DllImport("user32.dll")] static extern IntPtr GetClipboardOwner();
    [DllImport("user32.dll")] static extern IntPtr GetOpenClipboardWindow();
    [DllImport("user32.dll")] static extern IntPtr GetClipboardData(uint format);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window,out uint process);
    [DllImport("user32.dll")] static extern bool EmptyClipboard();
    [DllImport("user32.dll")] static extern IntPtr SetClipboardData(uint format,IntPtr data);
    [DllImport("kernel32.dll")] static extern IntPtr GlobalAlloc(uint flags,UIntPtr bytes);
    [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr memory);
    [DllImport("kernel32.dll")] static extern UIntPtr GlobalSize(IntPtr memory);
    [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr memory);
    [DllImport("kernel32.dll")] static extern IntPtr GlobalFree(IntPtr memory);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern uint RegisterClipboardFormat(string name);
    [DllImport("user32.dll")] static extern bool IsClipboardFormatAvailable(uint format);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window,uint flag);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x,int y);
    [DllImport("user32.dll")] static extern void mouse_event(uint flags,uint x,uint y,uint data,UIntPtr extra);
    [DllImport("user32.dll")] static extern IntPtr SetFocus(IntPtr window);
    [DllImport("user32.dll")] static extern bool RegisterHotKey(IntPtr window,int id,uint modifiers,uint key);
    [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr window,int id);
    [DllImport("user32.dll")] static extern void keybd_event(byte key,byte scan,uint flags,UIntPtr extra);
    [DllImport("user32.dll")] static extern bool DestroyCaret();
    [DllImport("user32.dll")] static extern bool CreateCaret(IntPtr window,IntPtr bitmap,int width,int height);
    [DllImport("user32.dll")] static extern bool SetCaretPos(int x,int y);
    [DllImport("user32.dll")] static extern bool GetCaretPos(out Point point);
    [DllImport("user32.dll")] static extern IntPtr GetKeyboardLayout(uint thread);
    [DllImport("user32.dll")] static extern bool GetKeyboardState(byte[] state);
    [DllImport("user32.dll")] static extern bool SetKeyboardState(byte[] state);
    [DllImport("imm32.dll")] static extern IntPtr ImmGetContext(IntPtr window);
    [DllImport("imm32.dll")] static extern bool ImmReleaseContext(IntPtr window,IntPtr context);
    [DllImport("imm32.dll")] static extern bool ImmGetOpenStatus(IntPtr context);
    [DllImport("imm32.dll")] static extern bool ImmSetOpenStatus(IntPtr context,bool open);
    [DllImport("imm32.dll")] static extern bool ImmGetConversionStatus(IntPtr context,out uint conversion,out uint sentence);
    [DllImport("imm32.dll")] static extern bool ImmSetConversionStatus(IntPtr context,uint conversion,uint sentence);
    [DllImport("imm32.dll",CharSet=CharSet.Unicode)] static extern int ImmGetCompositionStringW(IntPtr context,uint index,IntPtr buffer,uint length);
    // 仅在隔离宿主进程选择指定输入法，不修改用户默认输入法或其他进程的输入语言。
    [ComImport,Guid("71c6e74c-0f28-11d8-a82a-00065b84435c"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface InputProfiles {
        void ActivateProfile(uint type,ushort language,ref Guid clsid,ref Guid profile,IntPtr layout,uint flags);
    }
    static bool imeEnabled;
    static bool weType;
    static bool customInput;
    static object ImeState(bool includeComposition=true) {
        var context=ImmGetContext(input.Handle);uint conversion=0,sentence=0;
        try {
            ImmGetConversionStatus(context,out conversion,out sentence);
            return new {enabled=imeEnabled,open=ImmGetOpenStatus(context),conversion=conversion,compositionBytes=includeComposition?ImmGetCompositionStringW(context,8,IntPtr.Zero,0):0,layout=GetKeyboardLayout(0).ToInt64(),focused=input.Focused};
        } finally {ImmReleaseContext(input.Handle,context);}
    }
    static void EnableInputMethod() {
        var instance=Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("33c53a50-f456-4884-b049-85fd643ecfed")));
        try {
            var clsid=new Guid(weType?"86598fb9-66a2-463e-b9c2-aeb906d477ad":"81d4e9c9-1d3b-41bc-9e6c-4b40bf79e35e");var profile=new Guid(weType?"607fdf85-fcc8-4dbd-a365-41296f980c9c":"fa550b04-5ad7-411f-a5ac-ca038ec515d7");
            ((InputProfiles)instance).ActivateProfile(1,0x0804,ref clsid,ref profile,IntPtr.Zero,0x10000004);
            input.ImeMode=ImeMode.On;
            NativeImeMode();
            // TSF 激活可异步修改中英文状态，模式设置由测试命令在激活后再次核验。
            var keyboard=new byte[256];GetKeyboardState(keyboard);keyboard[20]=0;SetKeyboardState(keyboard);
            Record("ime-enabled",ImeState());
        } finally {Marshal.ReleaseComObject(instance);}
    }
    static void NativeImeMode(bool fullWidth=false) {
        var context=ImmGetContext(input.Handle);
        try {uint conversion,sentence;ImmGetConversionStatus(context,out conversion,out sentence);ImmSetConversionStatus(context,conversion|1|(fullWidth?8u:0u),sentence);ImmSetOpenStatus(context,true);}
        finally {ImmReleaseContext(input.Handle,context);}
    }
    static string eventsPath,controlPath,lastControl;
    static readonly List<Dictionary<string,object>> events = new List<Dictionary<string,object>>();
    static readonly JavaScriptSerializer json = new JavaScriptSerializer();
    static bool hideComposerEdges;
    static Form form;
    static InputBox input;
    static TextBox alternate;
    static bool nativeTextPaste;
    static bool preferHtml;
    static bool ctrlEnter;
    static DateTime releaseClipboard;
    static DataObject original;
    static uint ownClipboard;
    static string lastTextChangedAt;
    static string copyOnClear;
    static string copyOnBackspace;
    static bool ignoreClear;
    static bool enterOnPaste;
    static string triggerCopy;
    static bool selectionCaretAtEnd;
    static string collapsedCaretFault;
    static int pasteDelay;
    static int deferredTextMs, pasteGeneration;
    static int focusDelay, blurDelay;
    static bool ignoreNextPaste;
    static string pasteCaretMode;
    static Point pasteCaret;
    static bool pasteCaretActive;
    static bool ignoreBackspace;
    static bool bufferEvents,eventsDirty;
    static long recordingTicks;
    static void ApplyPasteCaret() {
        if(!pasteCaretActive)return;
        if(pasteCaretMode=="unchanged")SetCaretPos(pasteCaret.X,pasteCaret.Y);
        if(pasteCaretMode=="scrolling")SetCaretPos(2,-60);
        if(pasteCaretMode=="unavailable")DestroyCaret();
    }
    // .NET Framework 的 Clipboard.GetText(Html) 会按本机 ANSI 代码页解释原生载荷。
    // CF_HTML 的偏移和正文均按 UTF-8 字节计算，直接从系统格式解码。
    static string ClipboardHtml(IntPtr handle) {
        if(!OpenClipboard(handle))throw new InvalidOperationException("无法读取验收富文本");
        try {
            var memory=GetClipboardData(RegisterClipboardFormat("HTML Format"));
            int length=checked((int)GlobalSize(memory).ToUInt64());
            var bytes=new byte[length];
            var pointer=GlobalLock(memory);
            if(pointer==IntPtr.Zero)throw new InvalidOperationException("无法锁定验收富文本");
            try { Marshal.Copy(pointer,bytes,0,length); }
            finally { GlobalUnlock(memory); }
            int end=Array.IndexOf(bytes,(byte)0);
            return new System.Text.UTF8Encoding(false,true).GetString(bytes,0,end<0?length:end);
        } finally { CloseClipboard(); }
    }
    static void Record(string kind,object value) {
        var started=System.Diagnostics.Stopwatch.GetTimestamp();
        events.Add(new Dictionary<string,object>{{"kind",kind},{"value",value},{"at",DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()},{"sequence",GetClipboardSequenceNumber()}});
        if(bufferEvents)eventsDirty=true;else Flush();
        recordingTicks+=System.Diagnostics.Stopwatch.GetTimestamp()-started;
    }
    static void Flush() {
        var data=new Dictionary<string,object>{{"hwnd",form.Handle.ToInt64()},{"focus",input.Handle.ToInt64()},{"alternateFocus",alternate.Handle.ToInt64()},{"alternateDraft",alternate.Text},{"pid",System.Diagnostics.Process.GetCurrentProcess().Id},{"events",events},{"draft",input.Text},{"selectionStart",input.SelectionStart},{"selectionLength",input.SelectionLength},{"lastTextChangedAt",lastTextChangedAt},{"clipboardSequence",GetClipboardSequenceNumber()},{"recordingMs",recordingTicks*1000.0/System.Diagnostics.Stopwatch.Frequency}};
        File.WriteAllText(eventsPath,json.Serialize(data),new System.Text.UTF8Encoding(false));
    }
    static void ProtectOriginalClipboard() {
        var source=Clipboard.GetDataObject();original=new DataObject();if(source==null)return;
        foreach(var format in source.GetFormats(false)) {
            object data=source.GetData(format,false);
            var image=data as Image;if(image!=null)data=image.Clone();
            var stream=data as MemoryStream;if(stream!=null)data=new MemoryStream(stream.ToArray());
            if(data!=null)original.SetData(format,false,data);
        }
    }
    public static void Run(string output,string controls) { Run(output,controls,"WeWorkWindow"); }
    public static void Run(string output,string controls,string windowClass) {Run(output,controls,windowClass,false);}
    public static void Run(string output,string controls,string windowClass,bool enableIme) {
        imeEnabled=enableIme;
        eventsPath=output;controlPath=controls;ProtectOriginalClipboard();
        Application.EnableVisualStyles();
        form=new ClipboardForm(windowClass){Text="闪语通用发送验收",Width=600,Height=450,StartPosition=FormStartPosition.CenterScreen};
        var label=new Label{Text="仅用于本机文字、图片、文件与发送按键验收",Dock=DockStyle.Top,Height=32};
        // 仅在宿主内禁用输入法：普通按键回放立即形成文字，不把输入法候选误判为没有回放。
        input=new InputBox{Name="ShanyuChatInput",Multiline=true,Dock=DockStyle.Fill,Font=new Font("Microsoft YaHei UI",12),Text="已有草稿：",ImeMode=enableIme?ImeMode.On:ImeMode.Disable};
        alternate=new TextBox{Dock=DockStyle.Bottom,Text="另一输入位置（用于失焦验收）",Height=32,ImeMode=ImeMode.Disable};
        form.Controls.Add(input);form.Controls.Add(alternate);form.Controls.Add(label);
        // 快捷键回放和取消验收也记录普通输入，不能只观察剪贴板粘贴事件。
        // 用宿主实际收到文字的时刻核对首键延迟，排除启动 PowerShell 的耗时。
        input.TextChanged+=(sender,args)=>{lastTextChangedAt=DateTime.UtcNow.ToString("o");Flush();};alternate.TextChanged+=(sender,args)=>Flush();
        var timer=new Timer{Interval=40};timer.Tick+=(sender,args)=>{
            // 耗时专项只在消息处理间隙落盘，避免每个按键同步序列化／写盘干扰发送路径。
            if(eventsDirty){eventsDirty=false;Flush();}
            if(releaseClipboard!=DateTime.MinValue && DateTime.Now>=releaseClipboard){CloseClipboard();releaseClipboard=DateTime.MinValue;Record("clipboard-released",true);}
            if(!File.Exists(controlPath))return;string text;
            try{text=File.ReadAllText(controlPath);}catch(IOException){return;}
            if(text==lastControl)return;lastControl=text;
            try{
                var command=json.Deserialize<Dictionary<string,object>>(text);var action=(string)command["command"];
                if(action=="reset") {events.Clear();recordingTicks=0;copyOnClear=null;copyOnBackspace=null;ignoreClear=false;enterOnPaste=false;triggerCopy=null;pasteDelay=0;deferredTextMs=0;pasteGeneration++;ignoreNextPaste=false;pasteCaretMode=null;pasteCaretActive=false;ignoreBackspace=false;input.Text=command.ContainsKey("draft")?(string)command["draft"]:"";ctrlEnter=command.ContainsKey("ctrlEnter")&&(bool)command["ctrlEnter"];input.SelectionStart=input.TextLength;Flush();}
                if(action=="composer") {
                    // 模拟企微下方自绘输入框。左边线故意缺失，光标和收发按键由真正的系统 Edit 提供。
                    input.Dock = alternate.Dock = DockStyle.None;
                    alternate.SetBounds(16, 44, 160, 28);
                    input.BorderStyle = BorderStyle.None;
                    input.SetBounds(180, form.ClientSize.Height-120, form.ClientSize.Width-210, 60);
                    form.Paint += (s,e) => {
                        if (hideComposerEdges) return;
                        int x = input.Left-10, y = input.Top-42;
                        int right = input.Right+10, bottom = input.Bottom+41;
                        e.Graphics.DrawLine(Pens.Gray, x, y, right, y);
                        e.Graphics.DrawLine(Pens.Gray, x, bottom, right, bottom);
                        e.Graphics.DrawLine(Pens.Gray, right, y, right, bottom);
                    };
                    form.Refresh(); Flush();
                }
                if(action=="composer-uia") {hideComposerEdges=true;form.Refresh();Flush();}
                if(action=="composer-refresh") {
                    GetCaretPos(out pasteCaret);
                    if(DestroyCaret()) {
                        // 模拟编辑器刷新，不依赖闪语是否查询选区。
                        var refresh=new Timer{Interval=210};
                        refresh.Tick+=(s,e)=>{
                            refresh.Stop();refresh.Dispose();
                            if(input.Focused && CreateCaret(input.Handle,IntPtr.Zero,1,input.Font.Height) && SetCaretPos(pasteCaret.X,pasteCaret.Y))
                                Record("caret-restored",true);
                        };
                        refresh.Start();
                    }
                }
                if(action=="input-readonly") {input.ReadOnly=(bool)command["enabled"];Record("readonly",input.ReadOnly);}
                if(action=="native-text-paste") {nativeTextPaste=true;}
                if(action=="prefer-html") {preferHtml=(bool)command["enabled"];}
                if(action=="input-password") {input.PasswordChar=(bool)command["enabled"]?'*':'\0';Record("password",(bool)command["enabled"]);}
                if(action=="buffer-events") {bufferEvents=(bool)command["enabled"];}
                if(action=="ignore-backspace") {ignoreBackspace=true;}
                if(action=="paste-delay") {pasteDelay=Convert.ToInt32(command["milliseconds"]);}
                if(action=="defer-text-paste") {deferredTextMs=Convert.ToInt32(command["milliseconds"]);}
                if(action=="ignore-next-paste") {ignoreNextPaste=true;}
                if(action=="delay-activation") {
                    focusDelay=Convert.ToInt32(command["milliseconds"]);
                    blurDelay=command.ContainsKey("blurDelay")?Convert.ToInt32(command["blurDelay"]):0;
                }
                // 不预先激活闪语；只有隔离桌面的指定窗口确实位于点击处才允许按下。
                if(action=="click-client") {
                    var point=new Point(Convert.ToInt32(command["x"]),Convert.ToInt32(command["y"]));
                    if(GetAncestor(WindowFromPoint(point),2).ToInt64()!=Convert.ToInt64(command["window"]))throw new InvalidOperationException("验收按钮被遮挡");
                    SetCursorPos(point.X,point.Y);
                    Record("client-click",true);
                    mouse_event(2,0,0,0,UIntPtr.Zero);
                    if(command.ContainsKey("hold")) {
                        var up=new Timer{Interval=Convert.ToInt32(command["hold"])};
                        up.Tick+=(s,e)=>{up.Stop();up.Dispose();mouse_event(4,0,0,0,UIntPtr.Zero);Record("client-release",true);};up.Start();
                    } else {
                        mouse_event(4,0,0,0,UIntPtr.Zero);
                        if(command.ContainsKey("doubleClick")) {
                            System.Threading.Thread.Sleep(65);
                            mouse_event(2,0,0,0,UIntPtr.Zero);mouse_event(4,0,0,0,UIntPtr.Zero);
                        }
                        if(command.ContainsKey("blurAfter")) {
                            var blur=new Timer{Interval=70};
                            blur.Tick+=(s,e)=>{blur.Stop();blur.Dispose();alternate.Focus();Record("focus-changed",true);};blur.Start();
                        }
                    }
                }
                if(action=="confirm-shortcut" && GetForegroundWindow()==form.Handle && input.Focused) {
                    var marker=new UIntPtr(0x53595141);Record("confirm",true);
                    keybd_event(13,0x1C,0,marker);keybd_event(13,0x1C,2,marker);
                }
                if(action=="paste-caret") {pasteCaretMode=(string)command["mode"];}
                if(action=="trigger-copy") {triggerCopy=(string)command["mode"];}
                if(action=="selection-caret-end") {selectionCaretAtEnd=(bool)command["enabled"];}
                if(action=="collapsed-caret-fault") {collapsedCaretFault=(string)command["mode"];}
                if(action=="select") {input.Select(Convert.ToInt32(command["start"]),command.ContainsKey("length")?Convert.ToInt32(command["length"]):0);Record("selection-changed",true);}
                if(action=="copy-on-clear") {copyOnClear=(string)command["text"];}
                if(action=="copy-on-backspace") {copyOnBackspace=(string)command["text"];}
                if(action=="ignore-clear") {ignoreClear=true;}
                if(action=="enter-on-paste") {enterOnPaste=true;}
                if(action=="focus") {form.WindowState=FormWindowState.Normal;form.Activate();SetForegroundWindow(form.Handle);input.Focus();input.SelectionStart=input.TextLength;Flush();}
                if(action=="reserve-hotkey") {Record("hotkey-reserved",RegisterHotKey(form.Handle,0x5351,Convert.ToUInt32(command["modifiers"]),Convert.ToUInt32(command["key"])));}
                if(action=="release-hotkey") {UnregisterHotKey(form.Handle,0x5351);}
                // 在普通字母专项中关闭当前输入框的组字，同时保留投递前核验所需的 IME 窗口。
                if(action=="direct-input" && !imeEnabled && input.Focused) {
                    input.ImeMode=ImeMode.Off;
                    var context=ImmGetContext(input.Handle);
                    if(context!=IntPtr.Zero) {
                        try {ImmSetOpenStatus(context,false);}
                        finally {ImmReleaseContext(input.Handle,context);}
                    }
                }
                if(action=="blur") {alternate.Focus();Record("focus-changed",true);}
                if(action=="focus-roundtrip") {alternate.Focus();input.Focus();Record("focus-roundtrip",true);}
                if(action=="ime-on" && imeEnabled) {EnableInputMethod();}
                if(action=="ime-native" && imeEnabled) {NativeImeMode();}
                if(action=="ime-fullwidth" && imeEnabled) {NativeImeMode(true);}
                if(action=="ime-status" && imeEnabled) {Record("ime-status",ImeState());}
                // 在拥有光标的线程制造“应用不提供系统光标”及整窗容器，验证候选回退而非伪造产品坐标。
                if(action=="no-caret") {DestroyCaret();Record("caret-removed",true);}
                if(action=="full-input") {label.Visible=false;alternate.Visible=false;DestroyCaret();Record("full-input",true);}
                if(action=="restore-input") {label.Visible=true;alternate.Visible=true;alternate.Focus();input.Focus();input.SelectionStart=input.TextLength;Record("input-restored",true);}
                if(action=="switch-session") {
                    NotifyWinEvent(0x8006, form.Handle, -4, 1);
                    NotifyWinEvent(0x8006, form.Handle, -4, 2);
                    Record("session-changed",true);
                }
                if(action=="copy") {Clipboard.SetText((string)command["text"]);ownClipboard=GetClipboardSequenceNumber();Record("new-copy",true);}
                if(action=="copy-image") {using(var image=Image.FromFile((string)command["path"])){Clipboard.SetImage(image);}ownClipboard=GetClipboardSequenceNumber();Record("test-copy-image",true);}
                if(action=="copy-files") {var files=new System.Collections.Specialized.StringCollection();files.Add((string)command["path"]);Clipboard.SetFileDropList(files);ownClipboard=GetClipboardSequenceNumber();Record("test-copy-files",true);}
                // 声明格式但故意不响应延迟渲染；旧快照会读到空句柄，新投递不得请求原载荷。
                if(action=="copy-delayed") {
                    if(!OpenClipboard(form.Handle))throw new InvalidOperationException("无法准备延迟剪贴板格式。");
                    uint format=RegisterClipboardFormat("ShanyuQA.UnavailableDelayedData");
                    try {if(!EmptyClipboard())throw new InvalidOperationException("无法清空测试剪贴板。");SetClipboardData(format,IntPtr.Zero);}
                    finally {CloseClipboard();}
                    ownClipboard=GetClipboardSequenceNumber();Record("test-copy-delayed",IsClipboardFormatAvailable(format));
                }
                if(action=="inspect-clipboard") {
                    if(command.ContainsKey("text")) Record("clipboard-check", Clipboard.GetText()==(string)command["text"]);
                    else Record("clipboard-check", CountClipboardFormats()==0);
                }
                // 清理仅认领指定隔离客户端当前拥有的序号；用户后来复制的内容不属于测试。
                if(action=="adopt") {
                    if(OpenClipboard(form.Handle)) {
                        try {uint ownerPid;GetWindowThreadProcessId(GetClipboardOwner(),out ownerPid);
                            if(ownerPid==Convert.ToUInt32(command["ownerPid"]) && GetClipboardSequenceNumber()==Convert.ToUInt32(command["sequence"]))ownClipboard=GetClipboardSequenceNumber();}
                        finally {CloseClipboard();}
                    }
                }
                if(action=="hold") {
                    if(releaseClipboard!=DateTime.MinValue || !OpenClipboard(form.Handle))throw new InvalidOperationException("无法占用测试剪贴板。");
                    releaseClipboard=DateTime.Now.AddMilliseconds(command.ContainsKey("milliseconds")?Convert.ToInt32(command["milliseconds"]):1200);Record("clipboard-held",true);
                }
                // 持锁程序更新内容模拟等待期间的新复制，不依赖释放锁后的竞争时序。
                if(action=="copy-held") {
                    if(releaseClipboard==DateTime.MinValue)throw new InvalidOperationException("测试剪贴板尚未占用。");
                    var bytes=System.Text.Encoding.Unicode.GetBytes((string)command["text"]+"\0");
                    var memory=GlobalAlloc(2,(UIntPtr)bytes.Length);if(memory==IntPtr.Zero)throw new InvalidOperationException("无法分配测试剪贴板内存。");
                    var ptr=GlobalLock(memory);if(ptr==IntPtr.Zero){GlobalFree(memory);throw new InvalidOperationException("无法锁定测试剪贴板内存。");}
                    Marshal.Copy(bytes,0,ptr,bytes.Length);GlobalUnlock(memory);
                    if(!EmptyClipboard() || SetClipboardData(13,memory)==IntPtr.Zero){GlobalFree(memory);throw new InvalidOperationException("无法更新测试剪贴板。");}
                    ownClipboard=GetClipboardSequenceNumber();Record("new-copy-held",true);
                }
                if(action=="minimize") {form.WindowState=FormWindowState.Minimized;Record("minimized",true);}
                if(action=="close") {form.Close();}
            }catch(Exception e){Record("host-error",e.Message);}
        };
        form.Shown+=(sender,args)=>{input.Focus();input.SelectionStart=input.TextLength;Flush();timer.Start();};
        form.FormClosed+=(sender,args)=>{timer.Stop();if(releaseClipboard!=DateTime.MinValue)CloseClipboard();
            UnregisterHotKey(form.Handle,0x5351);
            // 只恢复本宿主最后复制的测试内容；用户在此之后复制的内容会保留。
            if(ownClipboard!=0 && GetClipboardSequenceNumber()==ownClipboard && original!=null)Clipboard.SetDataObject(original,true);
        };
        Application.Run(form);timer.Dispose();
    }
    sealed class ClipboardForm:ShanyuDockForm {
        // 同一输入宿主覆盖主窗口与独立聊天窗口，仍使用产品原有的精确窗口类识别。
        public ClipboardForm(string windowClass):base(windowClass) {}
        protected override void WndProc(ref Message msg) {
            // 原应用尚未处理失活时，填写窗可能已经确认，不能把旧的输入焦点当作恢复完成。
            if(msg.Msg==6 && (msg.WParam.ToInt64()&65535)==0 && blurDelay>0) {
                int delay=blurDelay;blurDelay=0;
                Record("deactivation-gap",true);System.Threading.Thread.Sleep(delay);
            }
            if(msg.Msg==0x305) {Record("render-request",msg.WParam.ToInt64());msg.Result=IntPtr.Zero;return;}
            if(msg.Msg==6 && (msg.WParam.ToInt64()&65535)!=0 && focusDelay>0) {
                // 交接期间不让 WinForms 先短暂恢复 Edit 然后再失焦；那是另一种应中断的场景。
                var restore=new Timer{Interval=focusDelay};focusDelay=0;
                SetFocus(IntPtr.Zero);Record("activation-gap",true);
                restore.Tick+=(s,e)=>{restore.Stop();restore.Dispose();if(GetForegroundWindow()==Handle)SetFocus(input.Handle);};restore.Start();
                msg.Result=IntPtr.Zero;return;
            }
            base.WndProc(ref msg);
        }
    }
    sealed class InputBox:TextBox {
        // 自定义类名仍使用系统 Edit 的窗口过程。产品不能依赖其内部状态，必须走企业微信退格路径；
        // 测试进程保留正文和选区，仅用于核对固定测试内容是否被误删。
        [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] struct WindowClass {
            public uint size,style;public IntPtr procedure;public int classExtra,windowExtra;
            public IntPtr instance,icon,cursor,background,menu,name,smallIcon;
        }
        [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern bool GetClassInfoEx(IntPtr instance,string name,ref WindowClass value);
        [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern ushort RegisterClassEx(ref WindowClass value);
        static bool registered;
        protected override CreateParams CreateParams {
            get {
                var value=base.CreateParams;
                if(customInput) {
                    if(!registered) {
                        var cls=new WindowClass{size=(uint)Marshal.SizeOf(typeof(WindowClass))};
                        if(!GetClassInfoEx(IntPtr.Zero,"EDIT",ref cls))throw new InvalidOperationException("无法读取测试输入框类型。");
                        cls.name=Marshal.StringToHGlobalUni("ShanyuKeyboardInput");cls.style|=0x4000;
                        try {if(RegisterClassEx(ref cls)==0)throw new InvalidOperationException("无法注册测试输入框类型。");}
                        finally {Marshal.FreeHGlobal(cls.name);}
                        registered=true;
                    }
                    value.ClassName="ShanyuKeyboardInput";
                }
                return value;
            }
        }
        protected override void WndProc(ref Message msg) {
            if(msg.Msg==0x303 && ignoreClear) {Record("trigger-clear-ignored",true);return;}
            if(msg.Msg==0x102 && msg.WParam.ToInt64()==8 && ignoreBackspace) {Record("trigger-backspace-ignored",true);return;}
            if(collapsedCaretFault!=null && msg.Msg==0x100 && (ModifierKeys&Keys.Shift)==0 && SelectionLength==0 &&
                (collapsedCaretFault=="start" && msg.WParam.ToInt64()==37 || collapsedCaretFault=="end" && msg.WParam.ToInt64()==39)) {
                // 模拟方向键未移动到约定端点；在默认处理前拦截，避免夹具短暂先到达正确位置。
                Record("collapsed-caret-fault",collapsedCaretFault);return;
            }
            base.WndProc(ref msg);
            if(msg.Msg==7 && input!=null && alternate!=null) Record("input-focus",true);
            if(msg.Msg==8 && input!=null && alternate!=null) Record("input-blur",true);
            // 自绘输入区可在反向选择时仍报告右端系统光标；不能用标准 Edit 的左端行为代替验收。
            if(selectionCaretAtEnd && (msg.Msg==0x100||msg.Msg==0x101) && SelectionLength>0) {
                var position=GetPositionFromCharIndex(SelectionStart+SelectionLength);
                SetCaretPos(position.X,position.Y);Record("selection-caret-end",true);
            }
            if(msg.Msg==0x303) {
                Record("trigger-clear",true);
                if(copyOnClear!=null) {Clipboard.SetText(copyOnClear);copyOnClear=null;ownClipboard=GetClipboardSequenceNumber();Record("new-copy",true);}
            }
            if(msg.Msg==0x102 && msg.WParam.ToInt64()==8) {
                Record("trigger-backspace",true);
                if(copyOnBackspace!=null) {Clipboard.SetText(copyOnBackspace);copyOnBackspace=null;ownClipboard=GetClipboardSequenceNumber();Record("new-copy",true);}
            }
            if(imeEnabled && input!=null && alternate!=null && (msg.Msg==0x10D||msg.Msg==0x10E||msg.Msg==0x10F||msg.Msg==0x282||!bufferEvents&&(msg.Msg==0x100||msg.Msg==0x101))) {
                // 只记消息种类、键态和组字长度；不读取或记录输入法组字正文。
                // 耗时专项只在 IME 通知时读取模式，避免每个合成按键都同步查询 TSF 组字。
                Record("ime-message",new {message=msg.Msg,code=msg.Msg==0x100||msg.Msg==0x101?msg.WParam.ToInt64():0,state=ImeState(!bufferEvents)});
            }
            ApplyPasteCaret();
        }
        protected override bool ProcessCmdKey(ref Message msg,Keys key) {
            if(imeEnabled && !bufferEvents && (key&Keys.KeyCode)==Keys.C) Record("copy-command",new {key=(int)key,selection=SelectionLength,sequence=GetClipboardSequenceNumber()});
            if(key==(Keys.Control|Keys.C) && triggerCopy!=null) {
                var mode=triggerCopy;triggerCopy=null;
                if(mode=="slow-valid") {
                    // 原目标持锁完成一次复制，中间清空与写入分别改变序号；不是第二次复制。
                    if(!OpenClipboard(Handle))throw new InvalidOperationException("无法准备慢复制夹具。");
                    try {
                        EmptyClipboard();System.Threading.Thread.Sleep(60);
                        var bytes=System.Text.Encoding.Unicode.GetBytes(SelectedText+"\0");
                        var memory=GlobalAlloc(2,(UIntPtr)bytes.Length);var pointer=GlobalLock(memory);
                        Marshal.Copy(bytes,0,pointer,bytes.Length);GlobalUnlock(memory);
                        if(SetClipboardData(13,memory)==IntPtr.Zero){GlobalFree(memory);throw new InvalidOperationException("慢复制夹具写入失败。");}
                    } finally {CloseClipboard();}
                    ownClipboard=GetClipboardSequenceNumber();
                }
                if(mode=="mismatch") {Clipboard.SetText("x");ownClipboard=GetClipboardSequenceNumber();}
                if(mode=="blur") {alternate.Focus();}
                Record("trigger-copy-test",mode);return true;
            }
            if(key==(Keys.Control|Keys.V)) {
                if(ignoreNextPaste) {ignoreNextPaste=false;Record("paste-ignored",null);return true;}
                // 模拟先接收 Ctrl+V、再异步读取文字的聊天控件；图片仍走同步处理。
                if(deferredTextMs>0 && IsClipboardFormatAvailable(13)) {
                    var generation=pasteGeneration;
                    var deferred=new Timer{Interval=deferredTextMs};
                    deferredTextMs=0;
                    deferred.Tick+=(sender,args)=>{
                        deferred.Stop();deferred.Dispose();
                        if(generation!=pasteGeneration || !Focused)return;
                        if(!Clipboard.ContainsText()) {Record("paste-text-lost",null);return;}
                        var text=Clipboard.GetText();SelectedText=text;Record("paste-text",text);
                    };
                    Record("paste-text-queued",null);deferred.Start();return true;
                }
                if(pasteDelay>0)System.Threading.Thread.Sleep(pasteDelay);
                if(nativeTextPaste) {
                    // 同一次打开剪贴板内读取 CF_UNICODETEXT。实际收到的内容进入宿主编辑框，空读不重试。
                    string pasted=null;
                    bool acquired=OpenClipboard(Handle);
                    int openError=acquired ? 0 : Marshal.GetLastWin32Error();
                    if(acquired)try {
                        var memory=GetClipboardData(13);
                        if(memory!=IntPtr.Zero) {var pointer=GlobalLock(memory);if(pointer!=IntPtr.Zero)try {pasted=Marshal.PtrToStringUni(pointer);} finally {GlobalUnlock(memory);}}
                    } finally {CloseClipboard();}
                    if(pasted==null) {
                        uint holder;
                        GetWindowThreadProcessId(GetOpenClipboardWindow(),out holder);
                        Record("paste-unavailable",new {holder,acquired,openError});return true;
                    }
                    SelectedText=pasted;Record("paste-text",pasted);return true;
                }
                if(pasteCaretMode!=null)GetCaretPos(out pasteCaret);
                if(preferHtml && Clipboard.ContainsText(TextDataFormat.Html)) {Record("paste-html",ClipboardHtml(Handle));}
                else if(Clipboard.ContainsFileDropList()) {var paths=Clipboard.GetFileDropList();var values=new string[paths.Count];paths.CopyTo(values,0);Record("paste-files",values);}
                else if(Clipboard.ContainsImage()) {using(var image=Clipboard.GetImage()){Record("paste-image",new int[]{image.Width,image.Height});}}
                else if(Clipboard.ContainsText()) {
                    var text=Clipboard.GetText();
                    if(text.Length==0) {
                        // 仅诊断空读；不补粘贴。只比较原生格式是否为空，不记录额外内容。
                        var sameSequence=GetClipboardSequenceNumber();
                        var busy=GetOpenClipboardWindow()!=IntPtr.Zero;
                        bool opened=OpenClipboard(Handle),nonempty=false;
                        if(opened)try {
                            var memory=GetClipboardData(13);
                            if(memory!=IntPtr.Zero) {var p=GlobalLock(memory);if(p!=IntPtr.Zero){nonempty=Marshal.ReadInt16(p)!=0;GlobalUnlock(memory);}}
                        } finally {CloseClipboard();}
                        Record("empty-ole-read",new {opened,busy,nonempty,unchanged=sameSequence==GetClipboardSequenceNumber()});
                    }
                    SelectedText=text;Record("paste-text",text);
                }
                else if(Clipboard.ContainsText(TextDataFormat.Html)) {
                    Record("paste-html",ClipboardHtml(Handle));
                }
                else Record("unsupported-format",Clipboard.GetDataObject().GetFormats());
                if(pasteCaretMode!=null) {pasteCaretActive=true;ApplyPasteCaret();Record("paste-caret",pasteCaretMode);}
                if(enterOnPaste) {
                    enterOnPaste=false;
                    // 在真实粘贴后40ms模拟用户回车，稳定复现产品原有120ms等待内的误报。
                    var enterTimer=new Timer{Interval=40};enterTimer.Tick+=(sender,args)=>{
                        enterTimer.Stop();enterTimer.Dispose();var marker=new UIntPtr(0x53595141);
                        keybd_event(13,0x1C,0,marker);keybd_event(13,0x1C,2,marker);
                    };enterTimer.Start();
                }
                return true;
            }
            if(key==Keys.Enter||key==(Keys.Control|Keys.Enter)) {
                var isCtrl=key==(Keys.Control|Keys.Enter);if(isCtrl==ctrlEnter){Record("send",new Dictionary<string,object>{{"text",Text},{"key",isCtrl?"Ctrl+Enter":"Enter"}});Clear();Flush();return true;}
            }
            return base.ProcessCmdKey(ref msg,key);
        }
    }
}
