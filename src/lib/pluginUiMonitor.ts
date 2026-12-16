export const PLUGIN_UI_MONITOR = `
(function(){
var failed=false,last='',pending;
window.addEventListener('ct-bridge-ready',function(){if(pending&&window.ct&&ct.__reportUiState){ct.__reportUiState(pending);pending=undefined;}});
function send(status,reason){var key=status+':'+(reason||'');if(key===last)return;last=key;var state={status:status,reason:reason};if(window.ct&&ct.__reportUiState)ct.__reportUiState(state);else pending=state;}
function fail(reason){failed=true;send('error',reason);}
window.addEventListener('error',function(e){
 if(!e.error&&(e.message==='ResizeObserver loop completed with undelivered notifications.'||e.message==='ResizeObserver loop limit exceeded'))return;
 fail(e.message||'Plugin UI script failed to load.');
});
window.addEventListener('unhandledrejection',function(e){fail(String(e.reason||'Plugin UI request failed.'));});
document.addEventListener('securitypolicyviolation',function(e){if(e.effectiveDirective==='script-src-elem'||e.effectiveDirective==='script-src')fail('Plugin UI script was blocked by its security policy.');});
function inspect(){
 if(failed)return;
 var root=document.getElementById('ct-root');
 var content=root||document.body;
 var present=content&&Array.from(content.childNodes).some(function(n){return n.nodeType===3?n.textContent.trim().length>0:n.nodeType===1&&!/^(SCRIPT|STYLE|LINK|META)$/.test(n.tagName);});
 send(present?'ready':'empty',present?undefined:'The plugin rendered no content'+(root?' into #ct-root. Check the plugin mount target.':'.'));
}
function watch(){new MutationObserver(inspect).observe(document.body,{childList:true,subtree:true,characterData:true});inspect();}
var localFileExt=/\\.(?:html?|css|js|mjs|cjs|ts|tsx|jsx|json|md|txt|csv|tsv|xml|yml|yaml|pdf|png|jpe?g|gif|webp|svg|ico|mp3|wav|mp4|webm|mov|zip|gz|tar|wasm|rs|py|go|sh|ps1|exe|dll)$/i;
function safeExternal(raw){var v=(raw||'').trim();if(!v)return null;if(/^(?:https?:\\/\\/[^\\s]+|mailto:[^\\s]+|tel:[^\\s]+)$/i.test(v))return v;if(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}(?::\\d{1,5})?(?:[/?#][^\\s]*)?$/i.test(v)&&(v.toLowerCase().indexOf('www.')===0||v.indexOf('/')!==-1||!localFileExt.test(v)))return 'https://'+v;return null;}
function prepLink(a){var raw=(a.getAttribute('href')||'').trim();if(!raw)return false;if(raw.charAt(0)==='#'){a.removeAttribute('target');return true;}var next=safeExternal(raw);if(!next)return false;if(next!==raw)a.setAttribute('href',next);a.setAttribute('target','_blank');a.setAttribute('rel','noopener noreferrer');return true;}
function onLink(e){if(e.type==='auxclick'&&e.button!==1)return;var t=e.target;var a=t&&t.closest?t.closest('a[href]'):null;if(!a)return;if(!prepLink(a)){e.preventDefault();e.stopPropagation();}}
document.addEventListener('click',onLink,true);
document.addEventListener('auxclick',onLink,true);
function scanLinks(){var all=document.querySelectorAll('a[href]');for(var i=0;i<all.length;i+=1)prepLink(all[i]);}
document.readyState==='loading'?document.addEventListener('DOMContentLoaded',function(){scanLinks();watch();},{once:true}):(scanLinks(),watch());
})();`;
