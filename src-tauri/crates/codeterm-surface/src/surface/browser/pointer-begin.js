(() => {
 const key = Symbol.for('domios.browser.pointer');
 let state = window[key];
 if (!state) {
   // randomUUID exists only in secure contexts; plain-http LAN pages still need pointer actions.
   state = {id:Array.from(crypto.getRandomValues(new Uint32Array(4)),n => n.toString(16)).join('-'),epoch:0,document};
   state.observer = new MutationObserver(() => state.epoch++);
   state.observer.observe(document,{subtree:true,childList:true,attributes:true,characterData:true});
   for (const event of ['input','pointerdown','keydown']) document.addEventListener(event,() => state.epoch++,true);
   window[key] = state;
 }
 if (state.observer.takeRecords().length) state.epoch++;
 return {id:state.id,epoch:state.epoch};
})()
