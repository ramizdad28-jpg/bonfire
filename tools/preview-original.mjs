import { chromium } from 'playwright';
import fs from 'node:fs/promises';
const browser = await chromium.launch({channel:'chrome', args:['--use-fake-device-for-media-stream']});
try {
  const page = await browser.newPage({viewport:{width:1280,height:800}, locale:'ru-RU', timezoneId:'UTC'});
  const root = new URL('../.original/app/ui/',import.meta.url);
  await fs.mkdir('evidence',{recursive:true});
  await page.route('**/*',async r=>{
    const url=new URL(r.request().url());
    if(url.origin!=='http://127.0.0.1:3100')return r.abort();
    const name=url.pathname.slice(1)||'index.html';
    if(!/^[a-z0-9._-]+$/i.test(name))return r.abort();
    try { await r.fulfill({path:new URL(name,root).pathname}); } catch {await r.abort();}
  });
  const snap=async name=>{
    const jpg=await page.screenshot({type:'jpeg',quality:68,animations:'disabled'});
    for(const part of jpg.toString('base64').match(/.{1,8000}/g)) console.log('SHOT before-'+name+' '+part);
    await page.screenshot({path:'evidence/before-'+name+'.png',animations:'disabled'});
  };
  await page.goto('http://127.0.0.1:3100/');
  await page.locator('#demo').waitFor();
  await snap('login');
  await page.click('#demo');
  await page.locator('.msg').first().waitFor();
  await snap('chat');
  await page.click('#call');
  await page.locator('#callBoard').waitFor();
  await snap('call');
  await page.click('#leaveBtn');
  await page.click('#settingsBtn');
  await page.getByText('Мой профиль',{exact:true}).waitFor();
  await snap('settings');
  await page.getByText('Мой профиль',{exact:true}).click();
  await snap('profile');
} finally { await browser.close(); }
