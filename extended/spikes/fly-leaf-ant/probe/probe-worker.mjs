self.onmessage = (e) => {
  self.postMessage({ ok: true, echo: e.data });
};
