import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

// 隔离 Debug 宿主在投递前记录就绪时间；读取日志不重试投递。
export async function capturePreparation({evidence}, rounds) {
  const log = await fs.readFile(path.join(evidence, 'data', 'shanyu.log'), 'utf8');
  const times = [...log.matchAll(/隔离投递就绪 (\d+)/g)].map(match => Number(match[1]));
  for (const round of rounds) {
    const ready = times.find(time => time >= round.started && time <= round.started + (round.send ?? round.sent));
    assert.ok(ready, '未找到本次投递就绪时间');
    round.ready = ready - round.started;
  }
}

// 测试专用。候选从确认键计时，另记初次触发时间。发送以独立输入宿主的消息为准。
export async function measureDeliveryEntries({page, native, appPid, rootId, evidence, invoke, settings, key, control, focus, receipt, until, delay, prepare, status}) {
  await prepare(false);
  await key(78);
  assert.ok((await status('全局入口微信输入法组字对照')).compositionBytes > 0);
  await key(27);
  await control('buffer-events',{enabled:true});
  const text='测速短句';
  const save = (title,shortcut,position) => invoke('save_phrase',{phrase:{id:'',rootId,groupId:null,title,color:'',background:'',shortcut,position,segments:[{blocks:[{kind:'text',text}]}]}});
  const one=await save('测速唯一','Ctrl+F8',2);
  await save('测速候选1','Ctrl+F9',3);
  await save('测速候选2','Ctrl+F9',4);
  const common=await invoke('save_common_phrase',{phrase:{id:'',text,position:0}});
  await settings({showCommon:true,customHotkeys:true,globalPhraseHotkeys:true,sequenceHotkeys:true,sequenceDirectSend:true});
  const search=page.getByRole('textbox',{name:'搜索话术、文件',exact:true});
  const button=page.locator('[data-row="'+one+'"] .row-send');
  const chip=page.locator('[data-common="'+common+'"]');
  await focus();await invoke('window_action',{action:'show'});
  await search.fill('测速唯一');await button.waitFor({state:'attached'});
  // 测速按钮使用唯一搜索结果，Ctrl+1 继续使用当前分类的第一条话术。
  await delay(250);await focus();
  await page.evaluate(async()=>{
    const api=window.__TAURI_INTERNALS__;
    await api.invoke('plugin:event|listen',{event:'delivery-busy',target:{kind:'Any'},handler:api.transformCallback(e=>{if(e.payload)window.__accepted=Date.now();})});
    for(const name of ['click','keydown'])document.addEventListener(name,e=>{
      if((name==='keydown'&&e.key==='Enter')||(name==='click'&&e.target.closest('.row-send')))window.__trigger=Date.now();
    },true);
  });
  const main = (await native(['-ProcessId',String(appPid),'-Title','闪语'])).handle;
  const rounds=[];
  for(const entry of ['主窗口','常用短语','序号','单候选快捷键','多候选选择']){
    if(process.env.SHANYU_MEASURE_ENTRY && !process.env.SHANYU_MEASURE_ENTRY.split(',').includes(entry))continue;
    for(let i=0;i<30;i++){
      await control('reset',{draft:''});
      await page.evaluate(()=>{window.__trigger=0;window.__accepted=0;});
      let trigger, opened;
      if(entry==='主窗口'||entry==='常用短语'){
        await invoke('window_action',{action:'show'});
        if(entry==='主窗口'){
          await search.fill('测速唯一');await button.locator('..').hover();await button.click();
        } else {
          const tab = await page.locator('.main-scope-tabs button.active').boundingBox();
          await native(['-Action','focus','-Handle',String(main),'-X',String(Math.round(tab.x+tab.width/2)),'-Y',String(Math.round(tab.y+tab.height/2))]);
          await until(() => chip.isEnabled());await chip.press('Enter');
        }
        trigger=await page.evaluate(()=>window.__trigger);
      } else if(entry==='序号'){
        trigger=Date.parse((await key(49,['-Ctrl'])).keyStartedAt);
      } else {
        opened=Date.parse((await key(entry==='单候选快捷键'?119:120,['-Ctrl'])).keyStartedAt);
        await until(()=>invoke('get_shortcut_candidates'));
        trigger=Date.parse((await key(13)).keyStartedAt);
      }
      const result=await until(receipt,v=>v.events.some(e=>e.kind==='send'));
      const sends=result.events.filter(e=>e.kind==='send'),pastes=result.events.filter(e=>e.kind==='paste-text');
      assert.equal(sends.length,1);assert.equal(pastes.length,1);assert.equal(sends[0].value.text,entry==='序号'?'测试话术':text);
      const accepted=await page.evaluate(()=>window.__accepted);
      assert.ok(trigger>0 && accepted>=trigger && sends[0].at>=trigger);
      const focusEvent=result.events.find(e=>e.kind==='input-focus'&&e.at>=trigger);
      rounds.push({entry,round:i+1,started:trigger,accepted:accepted-trigger,focus:focusEvent?focusEvent.at-trigger:null,paste:pastes[0].at-trigger,send:sends[0].at-trigger,shortcutToSend:opened?sends[0].at-opened:null});
      await fs.writeFile(path.join(evidence,'entry-timings.json'),JSON.stringify(rounds));
    }
    await capturePreparation({evidence},rounds.filter(r=>r.entry===entry));
    await fs.writeFile(path.join(evidence,'entry-timings.json'),JSON.stringify(rounds));
    console.log('完成30次 '+entry);
  }
}
