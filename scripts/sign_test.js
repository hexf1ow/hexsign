/*
 * Isolated signing-flow test rig.
 *
 * Drives a throwaway headless Chrome (never the shared VNC browser, never the
 * production site) against the STAGING copy of the HexSign client, with
 * geolocation granted and faked, so a document can actually be prepared and
 * signed end to end.
 *
 * usage: node sign_test.js <client-url> [pdf-path]
 *   e.g. node sign_test.js http://172.16.33.120:8599 /tmp/docid_test2.pdf
 */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const WebSocket = require('/home/superuser/whatsapp/node_modules/ws');

const CLIENT = process.argv[2] || 'http://172.16.33.120:8599';
const PDF = process.argv[3] || '/tmp/docid_test2.pdf';
const PORT = 9333;
const CHROME = '/home/superuser/chrome-headless/chrome-headless-shell-linux64/chrome-headless-shell';

const sleep = ms => new Promise(r => setTimeout(r, ms));

function get(path) {
  return new Promise((res, rej) => {
    http.get({ host: '127.0.0.1', port: PORT, path }, r => {
      let d = ''; r.on('data', c => d += c); r.on('end', () => res(JSON.parse(d)));
    }).on('error', rej);
  });
}

class Conn {
  constructor(url) {
    this.ws = new WebSocket(url, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
    this.id = 0; this.waiting = new Map();
    this.ready = new Promise(r => this.ws.on('open', r));
    this.ws.on('message', m => {
      const msg = JSON.parse(m);
      if (msg.id && this.waiting.has(msg.id)) {
        const { resolve, reject } = this.waiting.get(msg.id);
        this.waiting.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      setTimeout(() => { if (this.waiting.has(id)) { this.waiting.delete(id); reject(new Error('timeout ' + method)); } }, 60000);
    });
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('JS: ' + (r.exceptionDetails.text || '') + ' ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || ''));
    return r.result.value;
  }
}

(async () => {
  // Pre-grant geolocation in a throwaway profile: a flag-based grant is not
  // possible in headless, but a content-setting in Preferences is.
  const PROFILE = '/tmp/hexsign-rig-profile';
  fs.rmSync(PROFILE, { recursive: true, force: true });
  fs.mkdirSync(PROFILE + '/Default', { recursive: true });
  const stamp = String(Date.now() / 1000);
  fs.writeFileSync(PROFILE + '/Default/Preferences', JSON.stringify({
    profile: {
      default_content_setting_values: { geolocation: 1 },
      content_settings: { exceptions: { geolocation: { [CLIENT + ',*']: { setting: 1, last_modified: stamp } } } }
    }
  }));

  const chrome = spawn(CHROME, [
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${PROFILE}`,
    '--no-sandbox', '--disable-gpu', '--window-size=1440,900',
    `--unsafely-treat-insecure-origin-as-secure=${CLIENT}`,
    'about:blank'
  ], { stdio: 'ignore' });

  try {
    let ver;
    for (let i = 0; i < 40; i++) {
      try { ver = await get('/json/version'); break; } catch { await sleep(400); }
    }
    if (!ver) throw new Error('headless chrome did not start');

    const browser = new Conn(ver.webSocketDebuggerUrl);
    await browser.ready;
    console.log('geolocation pre-granted via profile for', CLIENT);

    const { targetId } = await browser.send('Target.createTarget', { url: CLIENT + '/' });
    const page = new Conn(`ws://127.0.0.1:${PORT}/devtools/page/${targetId}`);
    await page.ready;
    await page.send('Page.enable');
    // The location gate is verified in production already; here we stub it so the
    // test can reach the signing step and exercise the doc-id stamp itself.
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
      const pos = { coords: { latitude: -33.9105, longitude: 151.1946, accuracy: 15, altitude: null, altitudeAccuracy: null, heading: null, speed: null }, timestamp: Date.now() };
      if (navigator.permissions && navigator.permissions.query) {
        const q = navigator.permissions.query.bind(navigator.permissions);
        navigator.permissions.query = (d) => (d && d.name === 'geolocation') ? Promise.resolve({ state: 'granted', onchange: null, addEventListener(){}, removeEventListener(){} }) : q(d);
      }
      navigator.geolocation.getCurrentPosition = (ok) => setTimeout(() => ok(pos), 10);
      navigator.geolocation.watchPosition = (ok) => { setTimeout(() => ok(pos), 10); return 1; };
    })();` });

    await page.send('Runtime.enable');
    await page.send('Emulation.setGeolocationOverride', { latitude: -33.9105, longitude: 151.1946, accuracy: 15 });

    // carry the logged-in session over from the production origin
    const ls = JSON.parse(fs.readFileSync('/tmp/prod_ls.json', 'utf8'));
    await sleep(2500);
    await page.eval(`(() => {
      window.__logs = [];
      ['log','error','warn'].forEach(k => { const o = console[k].bind(console);
        console[k] = (...a) => { try { window.__logs.push(k + ': ' + a.map(x => typeof x === 'string' ? x : (x && x.message) || JSON.stringify(x)).join(' ').slice(0, 400)); } catch (e) {} o(...a); }; });
      return 'hooked';
    })()`);

    const origin = await page.eval('location.origin');
    console.log('page origin:', origin);
    await page.eval(`(() => { localStorage.clear(); Object.entries(${JSON.stringify(ls)}).forEach(([k,v]) => localStorage.setItem(k,v)); return 'ls set'; })()`);

    // upload
    await page.send('Page.navigate', { url: CLIENT + '/form/sHAnZphf69' });
    await sleep(6000);
    const doc = await page.send('DOM.getDocument', { depth: -1 });
    const inp = await page.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: 'input[type=file]' });
    await page.send('DOM.setFileInputFiles', { files: [PDF], nodeId: inp.nodeId });
    await sleep(3000);
    console.log('next:', await page.eval(`(() => { const b=[...document.querySelectorAll('button')].find(e=>(e.innerText||'').trim()==='Next'); if(b){b.click(); return 'clicked';} return 'no Next'; })()`));
    await sleep(14000);
    console.log('editor url:', await page.eval('location.href'));


    await page.eval(`(() => {
      window.__logs = [];
      ['log','error','warn'].forEach(k => { const o = console[k].bind(console);
        console[k] = (...a) => { try { window.__logs.push(k + ': ' + a.map(x => typeof x === 'string' ? x : (x && x.message) || JSON.stringify(x)).join(' ').slice(0, 400)); } catch (e) {} o(...a); }; });
      return 'hooked';
    })()`);
    console.log('drop field:', await page.eval(`(() => {
      const src=[...document.querySelectorAll('[draggable="true"]')].find(e=>/^Sig/i.test((e.innerText||'').trim()));
      const pg=[...document.querySelectorAll('canvas')].filter(e=>e.getBoundingClientRect().width>300)[0];
      if(!src||!pg) return 'missing widget/page';
      const pr=pg.getBoundingClientRect(); const cx=pr.x+pr.width*0.4, cy=pr.y+pr.height*0.72;
      const dt=new DataTransfer(); const mk=(t)=>new DragEvent(t,{bubbles:true,cancelable:true,dataTransfer:dt,clientX:cx,clientY:cy});
      src.dispatchEvent(mk('dragstart')); pg.dispatchEvent(mk('dragenter')); pg.dispatchEvent(mk('dragover'));
      pg.dispatchEvent(mk('drop')); src.dispatchEvent(mk('dragend'));
      return 'dropped';
    })()`));
    await sleep(3500);
    console.log('save sig:', await page.eval(`(() => { const b=[...document.querySelectorAll('a,button,div[role="button"]')].find(e=>/^Save$/i.test((e.innerText||'').trim())); if(b){b.click(); return 'clicked';} return 'no Save'; })()`));
    await sleep(3000);
    console.log('finish:', await page.eval(`(() => { const b=[...document.querySelectorAll('button,div[role="button"]')].find(e=>(e.innerText||'').trim()==='Finish'); if(b){b.click(); return 'clicked';} return 'no Finish'; })()`));
    await sleep(16000);

    console.log('final url:', await page.eval('location.href'));
    console.log('final text:', (await page.eval("document.body.innerText.replace(/\\n+/g,' | ')")).slice(-320));
    console.log('logs:', JSON.stringify(await page.eval('(window.__logs||[]).slice(-25)')));
  } catch (e) {
    console.log('RIG ERROR:', e.message);
  } finally {
    chrome.kill('SIGKILL');
  }
})();
