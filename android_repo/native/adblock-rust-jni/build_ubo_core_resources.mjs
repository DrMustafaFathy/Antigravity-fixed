import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function b64(value) {
  return Buffer.from(value, 'utf8').toString('base64');
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function transparentPngBase64(width, height) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rawRow = Buffer.alloc(1 + width * 4); // filter byte 0 + transparent RGBA pixels
  const raw = Buffer.concat(Array.from({ length: height }, () => rawRow));
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]).toString('base64');
}

function template(name, aliases, code) {
  const trimmed = code.trim();
  // Validate template syntax with placeholders substituted by safe strings.
  const testCode = trimmed.replace(/\{\{\d+\}\}/g, 'test');
  new Function(testCode);
  return {
    name,
    aliases,
    kind: 'template',
    content: b64(trimmed)
  };
}

function mimeResource(name, aliases, mime, content, isBase64 = false) {
  if (mime === 'application/javascript' && !isBase64) {
    new Function(content);
  }
  return {
    name,
    aliases,
    kind: { mime },
    content: isBase64 ? content : b64(content)
  };
}

// Helper source shared inside scriptlets that parse regex / negation arguments.
const REGEX_HELPER = `
  function fgCleanArg(v, token) {
    if (v === undefined || v === null || v === token) return '';
    return String(v);
  }
  function fgToRegex(s) {
    if (!s) return /^/;
    if (s.charAt(0) === '/' && s.lastIndexOf('/') > 0) {
      var idx = s.lastIndexOf('/');
      try { return new RegExp(s.slice(1, idx), s.slice(idx + 1)); } catch (e) {}
    }
    return new RegExp(s.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&'));
  }
  function fgParseMatcher(raw) {
    var s = String(raw || '');
    var neg = false;
    if (s.charAt(0) === '!') {
      neg = true;
      s = s.slice(1);
    }
    return { neg: neg, re: fgToRegex(s) };
  }
  function fgMatches(raw, matcher) {
    var hit = matcher.re.test(String(raw));
    return matcher.neg ? !hit : hit;
  }
`;

// Helper for descriptor-chaining nested dotted properties without clobbering sibling traps.
const CHAIN_VALUE_HELPER = `
  function fgParseConstant(raw) {
    if (raw === 'false') return false;
    if (raw === 'true') return true;
    if (raw === 'null') return null;
    if (raw === 'undefined') return undefined;
    if (raw === "''") return '';
    if (raw === 'emptyArr') return [];
    if (raw === 'emptyObj') return {};
    if (raw === 'noopFunc') return function () {};
    if (raw === 'trueFunc') return function () { return true; };
    if (raw === 'falseFunc') return function () { return false; };
    if (raw === 'NaN') return NaN;
    if (raw === 'yes') return true;
    if (raw === 'no') return false;
    if (/^-?\\d+(?:\\.\\d+)?$/.test(raw)) return Number(raw);
    return raw;
  }
  function fgIsObject(v) {
    return v !== null && (typeof v === 'object' || typeof v === 'function');
  }
  function fgMakeMagic() {
    return 'fg' + Math.random().toString(36).slice(2) + Date.now().toString(36);
  }
  function fgMakeSeen() {
    if (typeof WeakSet === 'function') {
      var ws = new WeakSet();
      return { has: function (o) { return ws.has(o); }, add: function (o) { ws.add(o); } };
    }
    var arr = [];
    return { has: function (o) { return arr.indexOf(o) !== -1; }, add: function (o) { arr.push(o); } };
  }
  function fgInstallErrorFilter(magic) {
    if (!window.__fgErrFilters) {
      window.__fgErrFilters = Object.create(null);
      window.addEventListener('error', function (ev) {
        var msg = ev && ev.message ? String(ev.message) : '';
        var keys = Object.keys(window.__fgErrFilters);
        for (var i = 0; i < keys.length; i++) {
          if (msg.indexOf(keys[i]) !== -1) {
            ev.preventDefault();
            ev.stopImmediatePropagation();
            return false;
          }
        }
      }, true);
    }
    window.__fgErrFilters[magic] = true;
  }
`;

const uboCoreResources = [
  // ---- Scriptlets (kind: "template") ----

  template(
    'set-constant.js',
    ['set-constant', 'set.js', 'set', 'trusted-set-constant.js', 'trusted-set-constant', 'trusted-set.js', 'trusted-set'],
    `(function () {
  try {
    ${CHAIN_VALUE_HELPER}
    var chain = '{{1}}';
    if (!chain || chain === '{{' + '1}}') return;
    var rawValue = '{{2}}';
    if (rawValue === '{{' + '2}}') return;
    var cValue = fgParseConstant(rawValue);
    var parts = chain.split('.');
    var seenByIdx = parts.map(function () { return fgMakeSeen(); });
    function applyConstant(owner, prop) {
      if (!fgIsObject(owner)) return;
      var desc = null;
      try { desc = Object.getOwnPropertyDescriptor(owner, prop); } catch (e) {}
      if (desc && desc.configurable === false) {
        if (desc.writable) {
          try { owner[prop] = cValue; } catch (e) {}
        }
        return;
      }
      var prevGet = desc && desc.get;
      var prevSet = desc && desc.set;
      try {
        Object.defineProperty(owner, prop, {
          configurable: true,
          enumerable: desc ? desc.enumerable : true,
          get: function () {
            if (prevGet) { try { prevGet.call(this); } catch (e) {} }
            return cValue;
          },
          set: function (v) {
            if (prevSet) { try { prevSet.call(this, v); } catch (e) {} }
          }
        });
      } catch (e) {
        try { owner[prop] = cValue; } catch (e2) {}
      }
    }
    function trapPath(owner, idx) {
      if (!fgIsObject(owner)) return;
      if (seenByIdx[idx].has(owner)) return;
      seenByIdx[idx].add(owner);
      var prop = parts[idx];
      if (idx === parts.length - 1) {
        applyConstant(owner, prop);
        return;
      }
      var desc = null;
      try { desc = Object.getOwnPropertyDescriptor(owner, prop); } catch (e) {}
      if (desc && desc.configurable === false) {
        var existing = undefined;
        try { existing = owner[prop]; } catch (e) {}
        if (fgIsObject(existing)) trapPath(existing, idx + 1);
        return;
      }
      var prevGet = desc && desc.get;
      var prevSet = desc && desc.set;
      var hasBacking = !(prevGet || prevSet);
      var currentVal = hasBacking ? owner[prop] : undefined;
      if (prevGet) {
        try {
          var initVal = prevGet.call(owner);
          if (fgIsObject(initVal)) trapPath(initVal, idx + 1);
        } catch (e) {}
      } else if (fgIsObject(currentVal)) {
        trapPath(currentVal, idx + 1);
      }
      try {
        Object.defineProperty(owner, prop, {
          configurable: true,
          enumerable: desc ? desc.enumerable : true,
          get: function () {
            var val = prevGet ? prevGet.call(this) : currentVal;
            if (fgIsObject(val)) trapPath(val, idx + 1);
            return val;
          },
          set: function (val) {
            if (prevSet) {
              prevSet.call(this, val);
              try {
                var after = prevGet ? prevGet.call(this) : val;
                if (fgIsObject(after)) trapPath(after, idx + 1);
              } catch (e) {}
            } else {
              currentVal = val;
              if (fgIsObject(val)) trapPath(val, idx + 1);
            }
          }
        });
      } catch (e) {}
    }
    trapPath(window, 0);
  } catch (e) {}
})();`
  ),

  template(
    'abort-on-property-read.js',
    ['abort-on-property-read', 'aopr.js', 'aopr'],
    `(function () {
  try {
    ${CHAIN_VALUE_HELPER}
    var chain = '{{1}}';
    if (!chain || chain === '{{' + '1}}') return;
    var magic = fgMakeMagic();
    var abort = function () { throw new ReferenceError(magic); };
    var origOnError = window.onerror;
    window.onerror = function (msg, src, line, col, err) {
      if (typeof msg === 'string' && msg.indexOf(magic) !== -1) return true;
      if (origOnError) return origOnError.apply(this, arguments);
      return false;
    };
    var parts = chain.split('.');
    var seenByIdx = parts.map(function () { return fgMakeSeen(); });
    function trapPath(owner, idx) {
      if (!fgIsObject(owner)) return;
      if (seenByIdx[idx].has(owner)) return;
      seenByIdx[idx].add(owner);
      var prop = parts[idx];
      var desc = null;
      try { desc = Object.getOwnPropertyDescriptor(owner, prop); } catch (e) {}
      if (idx === parts.length - 1) {
        if (desc && desc.configurable === false) return;
        try {
          Object.defineProperty(owner, prop, {
            configurable: true,
            enumerable: desc ? desc.enumerable : true,
            get: abort,
            set: function () {}
          });
        } catch (e) {}
        return;
      }
      if (desc && desc.configurable === false) {
        try { if (fgIsObject(owner[prop])) trapPath(owner[prop], idx + 1); } catch (e) {}
        return;
      }
      var prevGet = desc && desc.get;
      var prevSet = desc && desc.set;
      var hasBacking = !(prevGet || prevSet);
      var currentVal = hasBacking ? owner[prop] : undefined;
      if (prevGet) {
        try {
          var initVal = prevGet.call(owner);
          if (fgIsObject(initVal)) trapPath(initVal, idx + 1);
        } catch (e) {}
      } else if (fgIsObject(currentVal)) {
        trapPath(currentVal, idx + 1);
      }
      try {
        Object.defineProperty(owner, prop, {
          configurable: true,
          enumerable: desc ? desc.enumerable : true,
          get: function () {
            var val = prevGet ? prevGet.call(this) : currentVal;
            if (fgIsObject(val)) trapPath(val, idx + 1);
            return val;
          },
          set: function (val) {
            if (prevSet) {
              prevSet.call(this, val);
            } else {
              currentVal = val;
            }
            if (fgIsObject(val)) trapPath(val, idx + 1);
          }
        });
      } catch (e) {}
    }
    trapPath(window, 0);
  } catch (e) {}
})();`
  ),

  template(
    'abort-on-property-write.js',
    ['abort-on-property-write', 'aopw.js', 'aopw'],
    `(function () {
  try {
    ${CHAIN_VALUE_HELPER}
    var chain = '{{1}}';
    if (!chain || chain === '{{' + '1}}') return;
    var magic = fgMakeMagic();
    var abort = function () { throw new ReferenceError(magic); };
    var origOnError = window.onerror;
    window.onerror = function (msg, src, line, col, err) {
      if (typeof msg === 'string' && msg.indexOf(magic) !== -1) return true;
      if (origOnError) return origOnError.apply(this, arguments);
      return false;
    };
    var parts = chain.split('.');
    var seenByIdx = parts.map(function () { return fgMakeSeen(); });
    function trapPath(owner, idx) {
      if (!fgIsObject(owner)) return;
      if (seenByIdx[idx].has(owner)) return;
      seenByIdx[idx].add(owner);
      var prop = parts[idx];
      var desc = null;
      try { desc = Object.getOwnPropertyDescriptor(owner, prop); } catch (e) {}
      if (idx === parts.length - 1) {
        if (desc && desc.configurable === false) return;
        var prevGet = desc && desc.get;
        var val = prevGet ? undefined : (desc ? desc.value : undefined);
        try {
          Object.defineProperty(owner, prop, {
            configurable: true,
            enumerable: desc ? desc.enumerable : true,
            get: function () { return prevGet ? prevGet.call(this) : val; },
            set: abort
          });
        } catch (e) {}
        return;
      }
      if (desc && desc.configurable === false) {
        try { if (fgIsObject(owner[prop])) trapPath(owner[prop], idx + 1); } catch (e) {}
        return;
      }
      var pGet = desc && desc.get;
      var pSet = desc && desc.set;
      var hasBacking = !(pGet || pSet);
      var currentVal = hasBacking ? owner[prop] : undefined;
      if (pGet) {
        try {
          var initVal = pGet.call(owner);
          if (fgIsObject(initVal)) trapPath(initVal, idx + 1);
        } catch (e) {}
      } else if (fgIsObject(currentVal)) {
        trapPath(currentVal, idx + 1);
      }
      try {
        Object.defineProperty(owner, prop, {
          configurable: true,
          enumerable: desc ? desc.enumerable : true,
          get: function () {
            var v = pGet ? pGet.call(this) : currentVal;
            if (fgIsObject(v)) trapPath(v, idx + 1);
            return v;
          },
          set: function (v) {
            if (pSet) pSet.call(this, v);
            else currentVal = v;
            if (fgIsObject(v)) trapPath(v, idx + 1);
          }
        });
      } catch (e) {}
    }
    trapPath(window, 0);
  } catch (e) {}
})();`
  ),

  template(
    'abort-current-script.js',
    ['abort-current-script', 'acs.js', 'acs', 'abort-current-inline-script.js', 'abort-current-inline-script', 'acis.js', 'acis'],
    `(function () {
  try {
    ${REGEX_HELPER}
    ${CHAIN_VALUE_HELPER}
    var target = fgCleanArg('{{1}}', '{{' + '1}}');
    if (!target) return;
    var needle = fgCleanArg('{{2}}', '{{' + '2}}');
    var search = fgCleanArg('{{3}}', '{{' + '3}}');
    var needleRe = needle ? fgToRegex(needle) : null;
    var searchRe = search ? fgToRegex(search) : null;
    var magic = fgMakeMagic();
    var origOnError = window.onerror;
    window.onerror = function (msg) {
      if (typeof msg === 'string' && msg.indexOf(magic) !== -1) return true;
      if (origOnError) return origOnError.apply(this, arguments);
      return false;
    };
    function shouldAbort() {
      var cur = document.currentScript;
      if (!cur) return false;
      var text = cur.textContent || '';
      if (needleRe && !needleRe.test(text)) return false;
      if (searchRe && !searchRe.test(cur.src || text)) return false;
      return true;
    }
    var parts = target.split('.');
    var owner = window;
    for (var i = 0; i < parts.length - 1; i++) {
      if (!fgIsObject(owner)) return;
      owner = owner[parts[i]];
    }
    if (!fgIsObject(owner)) return;
    var prop = parts[parts.length - 1];
    var desc = null;
    try { desc = Object.getOwnPropertyDescriptor(owner, prop); } catch (e) {}
    if (desc && desc.configurable === false) return;
    var currentVal = desc && !desc.get ? desc.value : undefined;
    var prevGet = desc && desc.get;
    var prevSet = desc && desc.set;
    Object.defineProperty(owner, prop, {
      configurable: true,
      enumerable: desc ? desc.enumerable : true,
      get: function () {
        if (shouldAbort()) throw new ReferenceError(magic);
        return prevGet ? prevGet.call(this) : currentVal;
      },
      set: function (v) {
        if (shouldAbort()) throw new ReferenceError(magic);
        if (prevSet) prevSet.call(this, v);
        else currentVal = v;
      }
    });
  } catch (e) {}
})();`
  ),

  template(
    'no-setTimeout-if.js',
    ['no-setTimeout-if', 'nostif.js', 'nostif', 'prevent-setTimeout.js', 'prevent-setTimeout', 'setTimeout-defuser.js', 'setTimeout-defuser'],
    `(function () {
  try {
    ${REGEX_HELPER}
    var rawNeedle = fgCleanArg('{{1}}', '{{' + '1}}');
    var rawDelay = fgCleanArg('{{2}}', '{{' + '2}}');
    var hasNeedle = rawNeedle !== '';
    var needleMatcher = hasNeedle ? fgParseMatcher(rawNeedle) : null;
    var hasDelay = rawDelay !== '';
    var delayNeg = hasDelay && rawDelay.charAt(0) === '!';
    var delayVal = hasDelay ? parseInt(delayNeg ? rawDelay.slice(1) : rawDelay, 10) : NaN;
    var orig = window.setTimeout;
    if (typeof orig !== 'function') return;
    window.setTimeout = function (fn, delay) {
      var fnStr = typeof fn === 'function' ? Function.prototype.toString.call(fn) : String(fn);
      var needleHit = !needleMatcher || fgMatches(fnStr, needleMatcher);
      var dNum = Number(delay);
      var delayHit = !hasDelay || isNaN(delayVal) || (delayNeg ? dNum !== delayVal : dNum === delayVal);
      if (needleHit && delayHit && (hasNeedle || hasDelay)) {
        return orig.call(this, function () {}, delay);
      }
      return orig.apply(this, arguments);
    };
  } catch (e) {}
})();`
  ),

  template(
    'no-setInterval-if.js',
    ['no-setInterval-if', 'nosiif.js', 'nosiif', 'prevent-setInterval.js', 'prevent-setInterval', 'setInterval-defuser.js', 'setInterval-defuser'],
    `(function () {
  try {
    ${REGEX_HELPER}
    var rawNeedle = fgCleanArg('{{1}}', '{{' + '1}}');
    var rawDelay = fgCleanArg('{{2}}', '{{' + '2}}');
    var hasNeedle = rawNeedle !== '';
    var needleMatcher = hasNeedle ? fgParseMatcher(rawNeedle) : null;
    var hasDelay = rawDelay !== '';
    var delayNeg = hasDelay && rawDelay.charAt(0) === '!';
    var delayVal = hasDelay ? parseInt(delayNeg ? rawDelay.slice(1) : rawDelay, 10) : NaN;
    var orig = window.setInterval;
    if (typeof orig !== 'function') return;
    window.setInterval = function (fn, delay) {
      var fnStr = typeof fn === 'function' ? Function.prototype.toString.call(fn) : String(fn);
      var needleHit = !needleMatcher || fgMatches(fnStr, needleMatcher);
      var dNum = Number(delay);
      var delayHit = !hasDelay || isNaN(delayVal) || (delayNeg ? dNum !== delayVal : dNum === delayVal);
      if (needleHit && delayHit && (hasNeedle || hasDelay)) {
        return orig.call(this, function () {}, delay);
      }
      return orig.apply(this, arguments);
    };
  } catch (e) {}
})();`
  ),

  template(
    'adjust-setTimeout.js',
    ['adjust-setTimeout', 'nano-setTimeout-booster.js', 'nano-stb.js', 'nano-stb'],
    `(function () {
  try {
    ${REGEX_HELPER}
    var rawNeedle = fgCleanArg('{{1}}', '{{' + '1}}');
    var rawDelay = fgCleanArg('{{2}}', '{{' + '2}}');
    var rawBoost = fgCleanArg('{{3}}', '{{' + '3}}');
    var needleRe = fgToRegex(rawNeedle);
    var matchDelay = rawDelay === '*' ? -1 : parseInt(rawDelay, 10);
    var boost = parseFloat(rawBoost);
    if (isNaN(boost) || boost <= 0) boost = 0.05;
    var orig = window.setTimeout;
    if (typeof orig !== 'function') return;
    window.setTimeout = function (fn, delay) {
      var args = Array.prototype.slice.call(arguments);
      var fnStr = typeof fn === 'function' ? Function.prototype.toString.call(fn) : String(fn);
      var d = Number(delay) || 0;
      if (needleRe.test(fnStr) && (matchDelay === -1 || isNaN(matchDelay) || d === matchDelay)) {
        args[1] = Math.max(0, Math.floor(d * boost));
      }
      return orig.apply(this, args);
    };
  } catch (e) {}
})();`
  ),

  template(
    'adjust-setInterval.js',
    ['adjust-setInterval', 'nano-setInterval-booster.js', 'nano-sib.js', 'nano-sib'],
    `(function () {
  try {
    ${REGEX_HELPER}
    var rawNeedle = fgCleanArg('{{1}}', '{{' + '1}}');
    var rawDelay = fgCleanArg('{{2}}', '{{' + '2}}');
    var rawBoost = fgCleanArg('{{3}}', '{{' + '3}}');
    var needleRe = fgToRegex(rawNeedle);
    var matchDelay = rawDelay === '*' ? -1 : parseInt(rawDelay, 10);
    var boost = parseFloat(rawBoost);
    if (isNaN(boost) || boost <= 0) boost = 0.05;
    var orig = window.setInterval;
    if (typeof orig !== 'function') return;
    window.setInterval = function (fn, delay) {
      var args = Array.prototype.slice.call(arguments);
      var fnStr = typeof fn === 'function' ? Function.prototype.toString.call(fn) : String(fn);
      var d = Number(delay) || 0;
      if (needleRe.test(fnStr) && (matchDelay === -1 || isNaN(matchDelay) || d === matchDelay)) {
        args[1] = Math.max(0, Math.floor(d * boost));
      }
      return orig.apply(this, args);
    };
  } catch (e) {}
})();`
  ),

  template(
    'no-window-open-if.js',
    ['no-window-open-if', 'nowoif.js', 'nowoif', 'window.open-defuser.js', 'window.open-defuser', 'prevent-window-open.js', 'prevent-window-open'],
    `(function () {
  try {
    ${REGEX_HELPER}
    var rawPattern = fgCleanArg('{{1}}', '{{' + '1}}');
    var rawDelay = fgCleanArg('{{2}}', '{{' + '2}}');
    var matcher = rawPattern ? fgParseMatcher(rawPattern) : null;
    var origOpen = window.open;
    if (typeof origOpen !== 'function') return;
    var makeStub = function () {
      var stub = {
        closed: false,
        focus: function () {},
        blur: function () {},
        close: function () { this.closed = true; },
        postMessage: function () {},
        location: { href: 'about:blank', replace: function () {}, assign: function () {} },
        document: { write: function () {}, writeln: function () {}, open: function () {}, close: function () {} }
      };
      var d = parseFloat(rawDelay);
      if (!isNaN(d) && d > 0) {
        setTimeout(function () { stub.closed = true; }, d * 1000);
      }
      return stub;
    };
    window.open = function (url) {
      var urlStr = url === undefined ? '' : String(url);
      if (!matcher || fgMatches(urlStr, matcher)) {
        return makeStub();
      }
      return origOpen.apply(this, arguments);
    };
  } catch (e) {}
})();`
  ),

  template(
    'prevent-addEventListener.js',
    ['prevent-addEventListener', 'addEventListener-defuser.js', 'addEventListener-defuser', 'aeld.js', 'aeld'],
    `(function () {
  try {
    ${REGEX_HELPER}
    var rawType = fgCleanArg('{{1}}', '{{' + '1}}');
    var rawPattern = fgCleanArg('{{2}}', '{{' + '2}}');
    var typeMatcher = rawType ? fgParseMatcher(rawType) : null;
    var patternMatcher = rawPattern ? fgParseMatcher(rawPattern) : null;
    var orig = EventTarget.prototype.addEventListener;
    if (typeof orig !== 'function') return;
    EventTarget.prototype.addEventListener = function (type, listener, options) {
      var fnStr = '';
      if (typeof listener === 'function') {
        try { fnStr = Function.prototype.toString.call(listener); } catch (e) {}
      } else if (listener && typeof listener.handleEvent === 'function') {
        try { fnStr = Function.prototype.toString.call(listener.handleEvent); } catch (e) {}
      } else if (listener !== undefined && listener !== null) {
        fnStr = String(listener);
      }
      var typeOk = !typeMatcher || fgMatches(String(type), typeMatcher);
      var patOk = !patternMatcher || fgMatches(fnStr, patternMatcher);
      if (typeOk && patOk && (typeMatcher || patternMatcher)) {
        return undefined;
      }
      return orig.apply(this, arguments);
    };
  } catch (e) {}
})();`
  ),

  template(
    'no-fetch-if.js',
    ['no-fetch-if', 'prevent-fetch.js', 'prevent-fetch'],
    `(function () {
  try {
    ${REGEX_HELPER}
    var raw = fgCleanArg('{{1}}', '{{' + '1}}');
    var war = fgCleanArg('{{2}}', '{{' + '2}}');
    if (!raw) return;
    var matcher = fgParseMatcher(raw);
    var orig = window.fetch;
    if (typeof orig !== 'function') return;
    window.fetch = function (input, init) {
      var url = '';
      if (typeof input === 'string') url = input;
      else if (input && typeof input.url === 'string') url = input.url;
      else if (input) url = String(input);
      if (fgMatches(url, matcher)) {
        var body = war === 'emptyObj' ? '{}' : (war === 'emptyArr' ? '[]' : '');
        var ct = (war === 'emptyObj' || war === 'emptyArr') ? 'application/json' : 'text/plain';
        return Promise.resolve(new Response(body, {
          status: 200,
          statusText: 'OK',
          headers: { 'Content-Type': ct }
        }));
      }
      return orig.apply(this, arguments);
    };
  } catch (e) {}
})();`
  ),

  template(
    'no-xhr-if.js',
    ['no-xhr-if', 'prevent-xhr.js', 'prevent-xhr'],
    `(function () {
  try {
    ${REGEX_HELPER}
    var raw = fgCleanArg('{{1}}', '{{' + '1}}');
    if (!raw) return;
    var matcher = fgParseMatcher(raw);
    var proto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
    if (!proto) return;
    var origOpen = proto.open;
    var origSend = proto.send;
    proto.open = function (method, url) {
      this.__fgBlocked = fgMatches(String(url || ''), matcher);
      return origOpen.apply(this, arguments);
    };
    proto.send = function () {
      if (this.__fgBlocked) {
        var xhr = this;
        try {
          Object.defineProperty(xhr, 'readyState', { value: 4, configurable: true });
          Object.defineProperty(xhr, 'status', { value: 200, configurable: true });
          Object.defineProperty(xhr, 'statusText', { value: 'OK', configurable: true });
          Object.defineProperty(xhr, 'responseText', { value: '', configurable: true });
          Object.defineProperty(xhr, 'response', { value: '', configurable: true });
        } catch (e) {}
        setTimeout(function () {
          try { if (typeof xhr.onreadystatechange === 'function') xhr.onreadystatechange(); } catch (e) {}
          try { if (typeof xhr.onload === 'function') xhr.onload(); } catch (e) {}
          try { xhr.dispatchEvent(new Event('load')); } catch (e) {}
          try { xhr.dispatchEvent(new Event('loadend')); } catch (e) {}
        }, 0);
        return;
      }
      return origSend.apply(this, arguments);
    };
  } catch (e) {}
})();`
  ),

  template(
    'noeval.js',
    ['noeval'],
    `(function () {
  try {
    window.eval = function () { return undefined; };
  } catch (e) {}
})();`
  ),

  template(
    'noeval-if.js',
    ['noeval-if', 'prevent-eval-if.js', 'prevent-eval-if'],
    `(function () {
  try {
    ${REGEX_HELPER}
    var raw = fgCleanArg('{{1}}', '{{' + '1}}');
    if (!raw) return;
    var matcher = fgParseMatcher(raw);
    var orig = window.eval;
    if (typeof orig !== 'function') return;
    window.eval = function (code) {
      if (fgMatches(String(code || ''), matcher)) return undefined;
      return orig.apply(this, arguments);
    };
  } catch (e) {}
})();`
  ),

  template(
    'remove-attr.js',
    ['remove-attr', 'ra.js', 'ra'],
    `(function () {
  try {
    var attr = '{{1}}';
    if (!attr || attr === '{{' + '1}}') return;
    var selector = '{{2}}';
    if (!selector || selector === '{{' + '2}}') selector = '[' + attr + ']';
    var attrs = attr.split('|');
    function run() {
      var nodes;
      try { nodes = document.querySelectorAll(selector); } catch (e) { return; }
      for (var i = 0; i < nodes.length; i++) {
        for (var j = 0; j < attrs.length; j++) {
          nodes[i].removeAttribute(attrs[j]);
        }
      }
    }
    run();
    if (typeof MutationObserver !== 'undefined') {
      new MutationObserver(run).observe(document.documentElement || document, {
        childList: true, subtree: true, attributes: true
      });
    }
  } catch (e) {}
})();`
  ),

  template(
    'remove-class.js',
    ['remove-class', 'rc.js', 'rc'],
    `(function () {
  try {
    var cls = '{{1}}';
    if (!cls || cls === '{{' + '1}}') return;
    var classes = cls.split('|');
    var selector = '{{2}}';
    if (!selector || selector === '{{' + '2}}') selector = classes.map(function (c) { return '.' + c; }).join(',');
    function run() {
      var nodes;
      try { nodes = document.querySelectorAll(selector); } catch (e) { return; }
      for (var i = 0; i < nodes.length; i++) {
        for (var j = 0; j < classes.length; j++) {
          if (nodes[i].classList) nodes[i].classList.remove(classes[j]);
        }
      }
    }
    run();
    if (typeof MutationObserver !== 'undefined') {
      new MutationObserver(run).observe(document.documentElement || document, {
        childList: true, subtree: true, attributes: true, attributeFilter: ['class']
      });
    }
  } catch (e) {}
})();`
  ),

  template(
    'remove-node-text.js',
    ['remove-node-text', 'rmnt.js', 'rmnt'],
    `(function () {
  try {
    ${REGEX_HELPER}
    var nodeName = fgCleanArg('{{1}}', '{{' + '1}}');
    var pattern = fgCleanArg('{{2}}', '{{' + '2}}');
    if (!nodeName || !pattern) return;
    var re = fgToRegex(pattern);
    var lower = nodeName.toLowerCase();
    function clean(root) {
      if (!root || !root.querySelectorAll) return;
      var nodes = root.querySelectorAll(lower);
      for (var i = 0; i < nodes.length; i++) {
        if (re.test(nodes[i].textContent || '')) {
          nodes[i].textContent = '';
          if (nodes[i].parentNode) nodes[i].parentNode.removeChild(nodes[i]);
        }
      }
    }
    clean(document);
    if (typeof MutationObserver !== 'undefined') {
      new MutationObserver(function () { clean(document); }).observe(document.documentElement || document, {
        childList: true, subtree: true
      });
    }
  } catch (e) {}
})();`
  ),

  template(
    'set-local-storage-item.js',
    ['set-local-storage-item'],
    `(function () {
  try {
    var k = '{{1}}';
    var v = '{{2}}';
    if (!k || k === '{{' + '1}}') return;
    if (v === '{{' + '2}}') v = '';
    if (v === '$remove$') window.localStorage.removeItem(k);
    else window.localStorage.setItem(k, v);
  } catch (e) {}
})();`
  ),

  template(
    'set-session-storage-item.js',
    ['set-session-storage-item'],
    `(function () {
  try {
    var k = '{{1}}';
    var v = '{{2}}';
    if (!k || k === '{{' + '1}}') return;
    if (v === '{{' + '2}}') v = '';
    if (v === '$remove$') window.sessionStorage.removeItem(k);
    else window.sessionStorage.setItem(k, v);
  } catch (e) {}
})();`
  ),

  template(
    'json-prune.js',
    ['json-prune'],
    `(function () {
  try {
    ${REGEX_HELPER}
    var rawProps = fgCleanArg('{{1}}', '{{' + '1}}');
    if (!rawProps) return;
    var requiredProps = fgCleanArg('{{2}}', '{{' + '2}}');
    var props = rawProps.split(/\\s+/);
    var reqs = requiredProps ? requiredProps.split(/\\s+/) : [];
    function hasPath(obj, path) {
      var cur = obj;
      var segs = path.split('.');
      for (var i = 0; i < segs.length; i++) {
        if (cur === null || typeof cur !== 'object' || !(segs[i] in cur)) return false;
        cur = cur[segs[i]];
      }
      return true;
    }
    function delPath(obj, path) {
      var segs = path.split('.');
      function walk(node, idx) {
        if (!node || typeof node !== 'object') return;
        var key = segs[idx];
        if (key === '*' || key === '[]') {
          var ks = Object.keys(node);
          for (var i = 0; i < ks.length; i++) {
            if (idx === segs.length - 1) delete node[ks[i]];
            else walk(node[ks[i]], idx + 1);
          }
          return;
        }
        if (!(key in node)) return;
        if (idx === segs.length - 1) delete node[key];
        else walk(node[key], idx + 1);
      }
      walk(obj, 0);
    }
    function prune(obj) {
      if (!obj || typeof obj !== 'object') return obj;
      for (var r = 0; r < reqs.length; r++) {
        if (!hasPath(obj, reqs[r])) return obj;
      }
      for (var p = 0; p < props.length; p++) {
        delPath(obj, props[p]);
      }
      return obj;
    }
    var origParse = JSON.parse;
    JSON.parse = function () {
      return prune(origParse.apply(this, arguments));
    };
    if (window.Response && window.Response.prototype && window.Response.prototype.json) {
      var origJson = Response.prototype.json;
      Response.prototype.json = function () {
        return origJson.apply(this, arguments).then(prune);
      };
    }
  } catch (e) {}
})();`
  ),

  template(
    'prevent-bab.js',
    ['prevent-bab', 'bab-defuser.js', 'bab-defuser', 'nobab', 'nobab.js', 'nobab2'],
    `(function () {
  try {
    var origTimeout = window.setTimeout;
    window.setTimeout = function (fn, delay) {
      if (typeof fn === 'function' && /bab_elementid|blockAdBlock|fuckAdBlock|adsbox.*offsetHeight|adblock.*detect/i.test(String(fn))) {
        return origTimeout.call(this, function () {}, delay);
      }
      return origTimeout.apply(this, arguments);
    };
    var origEval = window.eval;
    window.eval = function (s) {
      if (typeof s === 'string' && /BlockAdBlock|FuckAdBlock|bab_elementid/.test(s)) {
        return undefined;
      }
      return origEval.apply(this, arguments);
    };
    function Fab() {}
    Fab.prototype.setOption = function () { return this; };
    Fab.prototype.check = function (cb) { if (cb) this.emitEvent(false); return this; };
    Fab.prototype.emitEvent = function (detected) {
      if (!detected && this._notDetected) {
        for (var i = 0; i < this._notDetected.length; i++) {
          try { this._notDetected[i](); } catch (e) {}
        }
      }
      return this;
    };
    Fab.prototype.clearEvent = function () { this._notDetected = []; return this; };
    Fab.prototype.on = function (detected, fn) {
      if (!detected && typeof fn === 'function') {
        this._notDetected = this._notDetected || [];
        this._notDetected.push(fn);
        setTimeout(fn, 1);
      }
      return this;
    };
    Fab.prototype.onDetected = function () { return this; };
    Fab.prototype.onNotDetected = function (fn) { return this.on(false, fn); };
    var inst = new Fab();
    ['blockAdBlock', 'fuckAdBlock', 'sniffAdBlock'].forEach(function (k) {
      try {
        Object.defineProperty(window, k, { configurable: true, get: function () { return inst; }, set: function () {} });
      } catch (e) {}
    });
    ['BlockAdBlock', 'FuckAdBlock', 'SniffAdBlock'].forEach(function (k) {
      try {
        Object.defineProperty(window, k, { configurable: true, get: function () { return Fab; }, set: function () {} });
      } catch (e) {}
    });
  } catch (e) {}
})();`
  ),

  template(
    'nofab.js',
    ['nofab'],
    `(function () {
  try {
    function NoFab() {}
    NoFab.prototype.setOption = function () { return this; };
    NoFab.prototype.check = function () { return this; };
    NoFab.prototype.emitEvent = function () { return this; };
    NoFab.prototype.clearEvent = function () { return this; };
    NoFab.prototype.on = function (detected, fn) {
      if (!detected && typeof fn === 'function') setTimeout(fn, 1);
      return this;
    };
    NoFab.prototype.onDetected = function () { return this; };
    NoFab.prototype.onNotDetected = function (fn) { return this.on(false, fn); };
    var inst = new NoFab();
    try {
      Object.defineProperty(window, 'fuckAdBlock', { configurable: true, get: function () { return inst; }, set: function () {} });
      Object.defineProperty(window, 'blockAdBlock', { configurable: true, get: function () { return inst; }, set: function () {} });
      Object.defineProperty(window, 'FuckAdBlock', { configurable: true, get: function () { return NoFab; }, set: function () {} });
      Object.defineProperty(window, 'BlockAdBlock', { configurable: true, get: function () { return NoFab; }, set: function () {} });
    } catch (e) {}
  } catch (e) {}
})();`
  ),

  template(
    'prevent-refresh.js',
    ['prevent-refresh', 'refresh-defuser.js', 'refresh-defuser'],
    `(function () {
  try {
    function stopRefresh() {
      var metas = document.querySelectorAll('meta[http-equiv="refresh" i]');
      if (metas.length) {
        if (window.stop) window.stop();
        for (var i = 0; i < metas.length; i++) metas[i].remove();
      }
    }
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', stopRefresh, { once: true });
    } else {
      stopRefresh();
    }
  } catch (e) {}
})();`
  ),

  template(
    'window-close-if.js',
    ['window-close-if'],
    `(function () {
  try {
    ${REGEX_HELPER}
    var raw = fgCleanArg('{{1}}', '{{' + '1}}');
    var target = location.pathname + location.search;
    if (!raw || fgToRegex(raw).test(target)) {
      window.close();
    }
  } catch (e) {}
})();`
  ),

  // ---- Redirect surrogate resources (kind: { mime: ... }) ----

  mimeResource('empty', [], 'text/plain', ''),
  mimeResource('noop.txt', ['nooptext', 'noop.text'], 'text/plain', ''),
  mimeResource('noop.js', ['noopjs', 'noop-0.1s.js', 'noop-0.5s.js', 'noop-1s.js'], 'application/javascript', '(function(){})();'),
  mimeResource('noop.css', ['noopcss'], 'text/css', ''),
  mimeResource('noop.html', ['noopframe', 'noophtml'], 'text/html', '<!DOCTYPE html><html><head></head><body></body></html>'),
  mimeResource('noop.json', ['noopjson'], 'application/json', '{}'),
  mimeResource('noop-vast2.xml', ['noopvast2'], 'application/xml', '<VAST version="2.0"></VAST>'),
  mimeResource('noop-vast3.xml', ['noopvast3'], 'application/xml', '<VAST version="3.0"></VAST>'),
  mimeResource('noop-vast4.xml', ['noopvast4'], 'application/xml', '<VAST version="4.0"></VAST>'),
  mimeResource('noop-vmap1.xml', ['noopvmap1'], 'application/xml', '<vmap:VMAP xmlns:vmap="http://www.iab.net/videosuite/vmap" version="1.0"></vmap:VMAP>'),
  mimeResource(
    '1x1.gif',
    ['1x1-transparent.gif'],
    'image/gif',
    'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
    true
  ),
  mimeResource('2x2.png', ['2x2-transparent.png'], 'image/png', transparentPngBase64(2, 2), true),
  mimeResource('3x2.png', ['3x2-transparent.png'], 'image/png', transparentPngBase64(3, 2), true),
  mimeResource('32x32.png', ['32x32-transparent.png'], 'image/png', transparentPngBase64(32, 32), true),
  mimeResource(
    'googlesyndication_adsbygoogle.js',
    ['adsbygoogle.js', 'googlesyndication.com/adsbygoogle.js'],
    'application/javascript',
    `(function () {
  var w = window;
  w.adsbygoogle = w.adsbygoogle || {
    loaded: true,
    push: function () {}
  };
  var ph = w.adsbygoogle;
  if (typeof ph.push !== 'function') ph.push = function () {};
  ph.loaded = true;
})();`
  ),
  mimeResource(
    'google-analytics_analytics.js',
    ['analytics.js'],
    'application/javascript',
    `(function () {
  var noop = function () {};
  var ga = function () {
    var args = arguments;
    if (args.length && typeof args[args.length - 1] === 'function') {
      try { args[args.length - 1](); } catch (e) {}
    }
    var last = args.length && args[args.length - 1];
    if (last && typeof last.hitCallback === 'function') {
      try { last.hitCallback(); } catch (e) {}
    }
  };
  ga.q = [];
  ga.l = Date.now();
  ga.loaded = true;
  ga.create = function () { return { get: noop, set: noop, send: noop }; };
  ga.getAll = function () { return []; };
  ga.getByName = function () { return null; };
  var gaName = window.GoogleAnalyticsObject || 'ga';
  window[gaName] = window[gaName] || ga;
})();`
  ),
  mimeResource(
    'google-analytics_ga.js',
    ['ga.js'],
    'application/javascript',
    `(function () {
  var noop = function () {};
  var tracker = { _getLinkerUrl: function (u) { return u; }, _trackEvent: noop, _trackPageview: noop, _setVar: noop };
  window._gat = window._gat || { _createTracker: function () { return tracker; }, _getTracker: function () { return tracker; }, _getTrackerByName: function () { return tracker; } };
  window._gaq = window._gaq || { push: function (a) { if (typeof a === 'function') { try { a(); } catch (e) {} } } };
})();`
  ),
  mimeResource(
    'googletagmanager_gtm.js',
    ['gtm.js'],
    'application/javascript',
    `(function () {
  var noop = function () {};
  window.dataLayer = window.dataLayer || [];
  var dl = window.dataLayer;
  if (typeof dl.hide !== 'object') { dl.hide = { end: noop }; }
  if (typeof dl.push === 'function') {
    var orig = dl.push;
    dl.push = function (o) {
      if (o && typeof o === 'object' && typeof o.eventCallback === 'function') {
        setTimeout(o.eventCallback, 1);
      }
      return orig.apply(this, arguments);
    };
  }
  window.google_tag_manager = window.google_tag_manager || {};
})();`
  ),
  mimeResource(
    'googletagservices_gpt.js',
    ['gpt.js'],
    'application/javascript',
    `(function () {
  var noop = function () {};
  var noopThis = function () { return this; };
  var slot = { addService: noopThis, setTargeting: noopThis, clearTargeting: noopThis, defineSizeMapping: noopThis, setCollapseEmptyDiv: noopThis, set: noopThis, get: function () { return null; }, getSlotElementId: function () { return ''; } };
  var pubads = {
    addEventListener: noopThis, removeEventListener: noopThis,
    enableSingleRequest: noop, enableAsyncRendering: noop, enableSyncRendering: noop,
    collapseEmptyDivs: noop, disableInitialLoad: noop, refresh: noop, clear: noop,
    setTargeting: noopThis, clearTargeting: noopThis, set: noopThis, setRequestNonPersonalizedAds: noopThis,
    setCentering: noop, setCookieOptions: noop, setPrivacySettings: noop, updateCorrelator: noop
  };
  var gt = window.googletag = window.googletag || {};
  gt.apiReady = true;
  gt.pubadsReady = true;
  gt.cmd = gt.cmd || [];
  gt.cmd.push = function (fn) { if (typeof fn === 'function') { try { fn(); } catch (e) {} } return 0; };
  gt.defineSlot = function () { return slot; };
  gt.defineOutOfPageSlot = function () { return slot; };
  gt.destroySlots = noop;
  gt.display = noop;
  gt.enableServices = noop;
  gt.pubads = function () { return pubads; };
  gt.companionAds = function () { return { addEventListener: noopThis, setRefreshUnfilledSlots: noop }; };
  gt.sizeMapping = function () { return { addSize: noopThis, build: function () { return []; } }; };
})();`
  ),
  mimeResource(
    'popads.js',
    ['popads-dummy.js'],
    'application/javascript',
    `(function () {
  window.PopAds = window.PopAds || {};
  window.popns = window.popns || 'PopAds';
  window._pop = window._pop || [];
})();`
  ),
  mimeResource(
    'fuckadblock.js-3.2.0',
    ['blockadblock.js'],
    'application/javascript',
    `(function () {
  function Fab() {}
  Fab.prototype.setOption = function () { return this; };
  Fab.prototype.check = function () { return this; };
  Fab.prototype.emitEvent = function () { return this; };
  Fab.prototype.clearEvent = function () { return this; };
  Fab.prototype.on = function (detected, fn) {
    if (!detected && typeof fn === 'function') setTimeout(fn, 1);
    return this;
  };
  Fab.prototype.onDetected = function () { return this; };
  Fab.prototype.onNotDetected = function (fn) { return this.on(false, fn); };
  window.FuckAdBlock = window.FuckAdBlock || Fab;
  window.BlockAdBlock = window.BlockAdBlock || Fab;
  window.fuckAdBlock = window.fuckAdBlock || new Fab();
  window.blockAdBlock = window.blockAdBlock || new Fab();
})();`
  ),
  mimeResource(
    'nobab2.js',
    [],
    'application/javascript',
    `(function () {
  function Bab() {}
  Bab.prototype.setOption = function () { return this; };
  Bab.prototype.check = function () { return this; };
  Bab.prototype.on = function (d, fn) { if (!d && typeof fn === 'function') setTimeout(fn, 1); return this; };
  Bab.prototype.onDetected = function () { return this; };
  Bab.prototype.onNotDetected = function (fn) { return this.on(false, fn); };
  window.blockAdBlock = window.blockAdBlock || new Bab();
  window.fuckAdBlock = window.fuckAdBlock || new Bab();
})();`
  ),
  mimeResource(
    'scorecardresearch_beacon.js',
    ['beacon.js'],
    'application/javascript',
    '(function(){window.COMSCORE={purge:function(){},beacon:function(){}};})();'
  ),
  mimeResource(
    'amazon_apstag.js',
    ['apstag.js'],
    'application/javascript',
    '(function(){window.apstag={init:function(){},fetchBids:function(a,cb){if(typeof cb==="function")cb([]);},setDisplayBids:function(){},targetingKeys:function(){return[];}};})();'
  ),
  mimeResource(
    'amazon_ads.js',
    [],
    'application/javascript',
    '(function(){window.amznads={getTokens:function(){return[];},appendAdScript:function(){},setTargetingForGPTAsync:function(){}};})();'
  ),
  mimeResource(
    'prebid-ads.js',
    [],
    'application/javascript',
    '(function(){window.canRunAds=true;window.isAdBlockActive=false;})();'
  )
];

const outPath = path.join(__dirname, 'ubo_core_resources.json');
fs.writeFileSync(outPath, JSON.stringify(uboCoreResources, null, 2) + '\n', 'utf8');
console.log(`Wrote ${uboCoreResources.length} core uBO resources to ${outPath}`);
