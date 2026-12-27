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
  const rawRow = Buffer.alloc(1 + width * 4);
  const raw = Buffer.concat(Array.from({ length: height }, () => rawRow));
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]).toString('base64');
}

function template(name, aliases, code) {
  const trimmed = code.trim();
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

// Proxy-based native function wrapper: preserves Function.prototype.toString() -> [native code],
// .name, .length, and own keys without monkey-patching Function.prototype.toString itself.
const WRAP_HELPER = `
  function fgWrapFn(orig, applyHandler) {
    if (typeof orig !== 'function') return orig;
    if (typeof Proxy === 'function' && typeof Reflect !== 'undefined') {
      try {
        return new Proxy(orig, { apply: applyHandler });
      } catch (e) {}
    }
    return function () {
      return applyHandler(orig, this, arguments);
    };
  }
  function fgIsCaptchaUrl(u) {
    if (!u) return false;
    return /(?:https?:\\/\\/[^\\s)]*(?:captcha|turnstile|arkose|geetest|geevisit|frcapi|awswaf|altcha)|\\/cdn-cgi\\/challenge-platform\\/|\\/cdn-cgi\\/bm\\/)/i.test(String(u));
  }
  function fgIsCaptchaStack() {
    try {
      var s = (new Error()).stack || '';
      var lines = s.split('\\n');
      for (var i = 2; i < lines.length; i++) {
        if (fgIsCaptchaUrl(lines[i])) return true;
      }
      return false;
    } catch (e) {
      return false;
    }
  }
  function fgResolveChain(chain) {
    var parts = String(chain || '').split('.');
    var owner = window;
    for (var i = 0; i < parts.length - 1; i++) {
      if (owner === null || (typeof owner !== 'object' && typeof owner !== 'function')) return null;
      owner = owner[parts[i]];
    }
    if (owner === null || (typeof owner !== 'object' && typeof owner !== 'function')) return null;
    return { owner: owner, prop: parts[parts.length - 1] };
  }
`;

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
  function fgStackIsCaptcha() {
    try {
      var s = (new Error()).stack || '';
      var lines = s.split('\\n');
      for (var i = 2; i < lines.length; i++) {
        if (/(?:https?:\\/\\/[^\\s)]*(?:captcha|turnstile|arkose|geetest|geevisit|frcapi|awswaf|altcha)|\\/cdn-cgi\\/challenge-platform\\/|\\/cdn-cgi\\/bm\\/)/i.test(lines[i])) {
          return true;
        }
      }
      return false;
    } catch (e) {
      return false;
    }
  }
  function fgInstallAbortHandler(magic) {
    var origOnError = window.onerror;
    window.onerror = function (msg) {
      if (typeof msg === 'string' && msg.indexOf(magic) !== -1) return true;
      if (origOnError) return origOnError.apply(this, arguments);
      return false;
    };
  }
  function fgTrapIntermediate(owner, prop, desc, nextFn) {
    // Stealth: if an intermediate object already exists (e.g. window.HTMLIFrameElement),
    // traverse straight into it without converting its descriptor into an accessor!
    if (desc) {
      var existing = undefined;
      try { existing = owner[prop]; } catch (e) {}
      if (fgIsObject(existing)) {
        nextFn(existing);
        return;
      }
      if (desc.configurable === false) return;
    }
    var prevGet = desc && desc.get;
    var prevSet = desc && desc.set;
    var hasBacking = !(prevGet || prevSet);
    var currentVal = hasBacking ? (desc ? desc.value : undefined) : undefined;
    try {
      Object.defineProperty(owner, prop, {
        configurable: true,
        enumerable: desc ? desc.enumerable : true,
        get: function () {
          var val = prevGet ? prevGet.call(this) : currentVal;
          if (fgIsObject(val)) nextFn(val);
          return val;
        },
        set: function (val) {
          if (prevSet) {
            prevSet.call(this, val);
            try {
              var after = prevGet ? prevGet.call(this) : val;
              if (fgIsObject(after)) nextFn(after);
            } catch (e) {}
          } else {
            currentVal = val;
            if (fgIsObject(val)) nextFn(val);
          }
        }
      });
    } catch (e) {}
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
      fgTrapIntermediate(owner, prop, desc, function (next) {
        trapPath(next, idx + 1);
      });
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
    fgInstallAbortHandler(magic);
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
        var prevSet = desc && desc.set;
        var val = prevGet ? undefined : (desc ? desc.value : undefined);
        try {
          Object.defineProperty(owner, prop, {
            configurable: true,
            enumerable: desc ? desc.enumerable : true,
            get: function () {
              if (fgStackIsCaptcha()) {
                return prevGet ? prevGet.call(this) : val;
              }
              abort();
            },
            set: function (v) {
              if (prevSet) prevSet.call(this, v);
              else val = v;
            }
          });
        } catch (e) {}
        return;
      }
      fgTrapIntermediate(owner, prop, desc, function (next) {
        trapPath(next, idx + 1);
      });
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
    fgInstallAbortHandler(magic);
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
        var prevSet = desc && desc.set;
        var val = prevGet ? undefined : (desc ? desc.value : undefined);
        try {
          Object.defineProperty(owner, prop, {
            configurable: true,
            enumerable: desc ? desc.enumerable : true,
            get: function () { return prevGet ? prevGet.call(this) : val; },
            set: function (v) {
              if (fgStackIsCaptcha()) {
                if (prevSet) prevSet.call(this, v);
                else val = v;
                return;
              }
              abort();
            }
          });
        } catch (e) {}
        return;
      }
      fgTrapIntermediate(owner, prop, desc, function (next) {
        trapPath(next, idx + 1);
      });
    }
    trapPath(window, 0);
  } catch (e) {}
})();`
  ),

  template(
    'abort-on-stack-trace.js',
    ['abort-on-stack-trace', 'aost.js', 'aost'],
    `(function () {
  try {
    ${REGEX_HELPER}
    ${CHAIN_VALUE_HELPER}
    var chain = fgCleanArg('{{1}}', '{{' + '1}}');
    var rawNeedle = fgCleanArg('{{2}}', '{{' + '2}}');
    if (!chain || !rawNeedle) return;
    var matcher = fgParseMatcher(rawNeedle);
    var magic = fgMakeMagic();
    fgInstallAbortHandler(magic);
    function stackMatches() {
      var err = new Error();
      return fgMatches(err.stack || '', matcher);
    }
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
        var prevSet = desc && desc.set;
        var currentVal = desc && !prevGet ? desc.value : undefined;
        try {
          Object.defineProperty(owner, prop, {
            configurable: true,
            enumerable: desc ? desc.enumerable : true,
            get: function () {
              if (stackMatches()) throw new ReferenceError(magic);
              return prevGet ? prevGet.call(this) : currentVal;
            },
            set: function (v) {
              if (stackMatches()) throw new ReferenceError(magic);
              if (prevSet) prevSet.call(this, v);
              else currentVal = v;
            }
          });
        } catch (e) {}
        return;
      }
      fgTrapIntermediate(owner, prop, desc, function (next) {
        trapPath(next, idx + 1);
      });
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
    fgInstallAbortHandler(magic);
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
    'trusted-suppress-native-method.js',
    ['trusted-suppress-native-method', 'suppress-native-method.js', 'suppress-native-method'],
    `(function () {
  try {
    ${WRAP_HELPER}
    ${REGEX_HELPER}
    ${CHAIN_VALUE_HELPER}
    var methodPath = fgCleanArg('{{1}}', '{{' + '1}}');
    var signatureStr = fgCleanArg('{{2}}', '{{' + '2}}');
    var how = fgCleanArg('{{3}}', '{{' + '3}}') || 'abort';
    var stackArg = fgCleanArg('{{4}}', '{{' + '4}}');
    if (!methodPath) return;
    var resolved = fgResolveChain(methodPath);
    if (!resolved) return;
    var orig = resolved.owner[resolved.prop];
    if (typeof orig !== 'function') return;
    var stackMatcher = stackArg ? fgParseMatcher(stackArg) : null;
    var magic = fgMakeMagic();
    if (how === 'abort') fgInstallAbortHandler(magic);

    function parseArgPattern(token) {
      var t = String(token || '').trim();
      if (!t || t === '*') return function () { return true; };
      if (t === 'undefined') return function (v) { return v === undefined; };
      if (t === 'null') return function (v) { return v === null; };
      if (t === 'true') return function (v) { return v === true; };
      if (t === 'false') return function (v) { return v === false; };
      if (/^-?\\d+(?:\\.\\d+)?$/.test(t)) {
        var num = Number(t);
        return function (v) { return v === num; };
      }
      if ((t.charAt(0) === '"' && t.charAt(t.length - 1) === '"') ||
          (t.charAt(0) === "'" && t.charAt(t.length - 1) === "'")) {
        var literal = t.slice(1, -1);
        return function (v) { return String(v) === literal; };
      }
      if (t.charAt(0) === '{' || t.charAt(0) === '[') {
        try {
          var expected = JSON.parse(t);
          return function (v) {
            if (!v || typeof v !== 'object') return false;
            var keys = Object.keys(expected);
            for (var k = 0; k < keys.length; k++) {
              var key = keys[k];
              if (expected[key] !== v[key]) return false;
            }
            return true;
          };
        } catch (e) {}
      }
      var matcher = fgParseMatcher(t);
      return function (v) {
        if (typeof v === 'object' && v !== null) {
          try { return fgMatches(JSON.stringify(v), matcher); } catch (e) { return false; }
        }
        return fgMatches(v === undefined ? '' : String(v), matcher);
      };
    }

    var matchers = signatureStr ? signatureStr.split('|').map(parseArgPattern) : [];

    function argsMatch(args) {
      if (!matchers.length) return true;
      for (var i = 0; i < matchers.length; i++) {
        if (!matchers[i](args[i])) return false;
      }
      return true;
    }

    resolved.owner[resolved.prop] = fgWrapFn(orig, function (target, thisArg, args) {
      if (argsMatch(args) && !fgIsCaptchaStack()) {
        if (!stackMatcher || fgMatches((new Error()).stack || '', stackMatcher)) {
          if (how === 'abort') throw new ReferenceError(magic);
          if (how === 'prevent') return undefined;
        }
      }
      return Reflect.apply(target, thisArg, args);
    });
  } catch (e) {}
})();`
  ),

  template(
    'no-setTimeout-if.js',
    ['no-setTimeout-if', 'nostif.js', 'nostif', 'prevent-setTimeout.js', 'prevent-setTimeout', 'setTimeout-defuser.js', 'setTimeout-defuser'],
    `(function () {
  try {
    ${WRAP_HELPER}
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
    window.setTimeout = fgWrapFn(orig, function (target, thisArg, args) {
      if (fgIsCaptchaStack()) return Reflect.apply(target, thisArg, args);
      var fn = args[0];
      var delay = args[1];
      var fnStr = typeof fn === 'function' ? Function.prototype.toString.call(fn) : String(fn);
      var needleHit = !needleMatcher || fgMatches(fnStr, needleMatcher);
      var dNum = Number(delay);
      var delayHit = !hasDelay || isNaN(delayVal) || (delayNeg ? dNum !== delayVal : dNum === delayVal);
      if (needleHit && delayHit && (hasNeedle || hasDelay)) {
        return Reflect.apply(target, thisArg, [function () {}, delay]);
      }
      return Reflect.apply(target, thisArg, args);
    });
  } catch (e) {}
})();`
  ),

  template(
    'no-setInterval-if.js',
    ['no-setInterval-if', 'nosiif.js', 'nosiif', 'prevent-setInterval.js', 'prevent-setInterval', 'setInterval-defuser.js', 'setInterval-defuser'],
    `(function () {
  try {
    ${WRAP_HELPER}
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
    window.setInterval = fgWrapFn(orig, function (target, thisArg, args) {
      if (fgIsCaptchaStack()) return Reflect.apply(target, thisArg, args);
      var fn = args[0];
      var delay = args[1];
      var fnStr = typeof fn === 'function' ? Function.prototype.toString.call(fn) : String(fn);
      var needleHit = !needleMatcher || fgMatches(fnStr, needleMatcher);
      var dNum = Number(delay);
      var delayHit = !hasDelay || isNaN(delayVal) || (delayNeg ? dNum !== delayVal : dNum === delayVal);
      if (needleHit && delayHit && (hasNeedle || hasDelay)) {
        return Reflect.apply(target, thisArg, [function () {}, delay]);
      }
      return Reflect.apply(target, thisArg, args);
    });
  } catch (e) {}
})();`
  ),

  template(
    'adjust-setTimeout.js',
    ['adjust-setTimeout', 'nano-setTimeout-booster.js', 'nano-stb.js', 'nano-stb'],
    `(function () {
  try {
    ${WRAP_HELPER}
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
    window.setTimeout = fgWrapFn(orig, function (target, thisArg, args) {
      var nextArgs = Array.prototype.slice.call(args);
      var fn = nextArgs[0];
      var delay = nextArgs[1];
      var fnStr = typeof fn === 'function' ? Function.prototype.toString.call(fn) : String(fn);
      var d = Number(delay) || 0;
      if (needleRe.test(fnStr) && (matchDelay === -1 || isNaN(matchDelay) || d === matchDelay)) {
        nextArgs[1] = Math.max(0, Math.floor(d * boost));
      }
      return Reflect.apply(target, thisArg, nextArgs);
    });
  } catch (e) {}
})();`
  ),

  template(
    'adjust-setInterval.js',
    ['adjust-setInterval', 'nano-setInterval-booster.js', 'nano-sib.js', 'nano-sib'],
    `(function () {
  try {
    ${WRAP_HELPER}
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
    window.setInterval = fgWrapFn(orig, function (target, thisArg, args) {
      var nextArgs = Array.prototype.slice.call(args);
      var fn = nextArgs[0];
      var delay = nextArgs[1];
      var fnStr = typeof fn === 'function' ? Function.prototype.toString.call(fn) : String(fn);
      var d = Number(delay) || 0;
      if (needleRe.test(fnStr) && (matchDelay === -1 || isNaN(matchDelay) || d === matchDelay)) {
        nextArgs[1] = Math.max(0, Math.floor(d * boost));
      }
      return Reflect.apply(target, thisArg, nextArgs);
    });
  } catch (e) {}
})();`
  ),

  template(
    'no-window-open-if.js',
    ['no-window-open-if', 'nowoif.js', 'nowoif', 'window.open-defuser.js', 'window.open-defuser', 'prevent-window-open.js', 'prevent-window-open'],
    `(function () {
  try {
    ${WRAP_HELPER}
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
    window.open = fgWrapFn(origOpen, function (target, thisArg, args) {
      var url = args[0];
      var urlStr = url === undefined ? '' : String(url);
      if (!matcher || fgMatches(urlStr, matcher)) {
        return makeStub();
      }
      return Reflect.apply(target, thisArg, args);
    });
  } catch (e) {}
})();`
  ),

  template(
    'prevent-addEventListener.js',
    ['prevent-addEventListener', 'addEventListener-defuser.js', 'addEventListener-defuser', 'aeld.js', 'aeld'],
    `(function () {
  try {
    ${WRAP_HELPER}
    ${REGEX_HELPER}
    var rawType = fgCleanArg('{{1}}', '{{' + '1}}');
    var rawPattern = fgCleanArg('{{2}}', '{{' + '2}}');
    var typeMatcher = rawType ? fgParseMatcher(rawType) : null;
    var patternMatcher = rawPattern ? fgParseMatcher(rawPattern) : null;
    var orig = EventTarget.prototype.addEventListener;
    if (typeof orig !== 'function') return;
    EventTarget.prototype.addEventListener = fgWrapFn(orig, function (target, thisArg, args) {
      if (fgIsCaptchaStack()) return Reflect.apply(target, thisArg, args);
      var type = args[0];
      var listener = args[1];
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
      return Reflect.apply(target, thisArg, args);
    });
  } catch (e) {}
})();`
  ),

  template(
    'no-fetch-if.js',
    ['no-fetch-if', 'prevent-fetch.js', 'prevent-fetch'],
    `(function () {
  try {
    ${WRAP_HELPER}
    ${REGEX_HELPER}
    var raw = fgCleanArg('{{1}}', '{{' + '1}}');
    var war = fgCleanArg('{{2}}', '{{' + '2}}');
    if (!raw) return;
    var matcher = fgParseMatcher(raw);
    var orig = window.fetch;
    if (typeof orig !== 'function') return;
    window.fetch = fgWrapFn(orig, function (target, thisArg, args) {
      var input = args[0];
      var url = '';
      if (typeof input === 'string') url = input;
      else if (input && typeof input.url === 'string') url = input.url;
      else if (input) url = String(input);
      if (!fgIsCaptchaUrl(url) && !fgIsCaptchaStack() && fgMatches(url, matcher)) {
        var body = war === 'emptyObj' ? '{}' : (war === 'emptyArr' ? '[]' : '');
        var ct = (war === 'emptyObj' || war === 'emptyArr') ? 'application/json' : 'text/plain';
        return Promise.resolve(new Response(body, {
          status: 200,
          statusText: 'OK',
          headers: { 'Content-Type': ct }
        }));
      }
      return Reflect.apply(target, thisArg, args);
    });
  } catch (e) {}
})();`
  ),

  template(
    'trusted-replace-fetch-response.js',
    ['trusted-replace-fetch-response', 'replace-fetch-response.js', 'replace-fetch-response'],
    `(function () {
  try {
    ${WRAP_HELPER}
    ${REGEX_HELPER}
    var rawPattern = fgCleanArg('{{1}}', '{{' + '1}}');
    var replacement = fgCleanArg('{{2}}', '{{' + '2}}');
    var propsToMatch = fgCleanArg('{{3}}', '{{' + '3}}');
    if (!rawPattern) return;
    var patternRe = fgToRegex(rawPattern);
    var urlMatcher = propsToMatch ? fgParseMatcher(propsToMatch) : null;
    var orig = window.fetch;
    if (typeof orig !== 'function') return;
    window.fetch = fgWrapFn(orig, function (target, thisArg, args) {
      var input = args[0];
      var url = typeof input === 'string' ? input : (input && input.url ? input.url : '');
      if (urlMatcher && !fgMatches(url, urlMatcher)) {
        return Reflect.apply(target, thisArg, args);
      }
      return Reflect.apply(target, thisArg, args).then(function (resp) {
        try {
          return resp.text().then(function (text) {
            if (!patternRe.test(text)) {
              return new Response(text, { status: resp.status, statusText: resp.statusText, headers: resp.headers });
            }
            var replaced = text.replace(patternRe, replacement);
            return new Response(replaced, { status: resp.status, statusText: resp.statusText, headers: resp.headers });
          });
        } catch (e) {
          return resp;
        }
      });
    });
  } catch (e) {}
})();`
  ),

  template(
    'no-xhr-if.js',
    ['no-xhr-if', 'prevent-xhr.js', 'prevent-xhr'],
    `(function () {
  try {
    ${WRAP_HELPER}
    ${REGEX_HELPER}
    var raw = fgCleanArg('{{1}}', '{{' + '1}}');
    if (!raw) return;
    var matcher = fgParseMatcher(raw);
    var proto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
    if (!proto) return;
    var blockedMap = typeof WeakMap === 'function' ? new WeakMap() : null;
    var origOpen = proto.open;
    var origSend = proto.send;
    proto.open = fgWrapFn(origOpen, function (target, thisArg, args) {
      var reqUrl = String(args[1] || '');
      var blocked = !fgIsCaptchaUrl(reqUrl) && !fgIsCaptchaStack() && fgMatches(reqUrl, matcher);
      if (blockedMap) blockedMap.set(thisArg, blocked);
      return Reflect.apply(target, thisArg, args);
    });
    proto.send = fgWrapFn(origSend, function (target, thisArg, args) {
      if (blockedMap && blockedMap.get(thisArg)) {
        var xhr = thisArg;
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
        return undefined;
      }
      return Reflect.apply(target, thisArg, args);
    });
  } catch (e) {}
})();`
  ),

  template(
    'trusted-replace-xhr-response.js',
    ['trusted-replace-xhr-response', 'replace-xhr-response.js', 'replace-xhr-response'],
    `(function () {
  try {
    ${WRAP_HELPER}
    ${REGEX_HELPER}
    var rawPattern = fgCleanArg('{{1}}', '{{' + '1}}');
    var replacement = fgCleanArg('{{2}}', '{{' + '2}}');
    var propsToMatch = fgCleanArg('{{3}}', '{{' + '3}}');
    if (!rawPattern) return;
    var patternRe = fgToRegex(rawPattern);
    var urlMatcher = propsToMatch ? fgParseMatcher(propsToMatch) : null;
    var proto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
    if (!proto) return;
    var matchedMap = typeof WeakMap === 'function' ? new WeakMap() : null;
    var origOpen = proto.open;
    proto.open = fgWrapFn(origOpen, function (target, thisArg, args) {
      var url = String(args[1] || '');
      if (matchedMap) matchedMap.set(thisArg, !urlMatcher || fgMatches(url, urlMatcher));
      return Reflect.apply(target, thisArg, args);
    });
    var rtDesc = Object.getOwnPropertyDescriptor(proto, 'responseText');
    if (rtDesc && rtDesc.get) {
      var origRtGet = rtDesc.get;
      Object.defineProperty(proto, 'responseText', {
        configurable: true,
        enumerable: rtDesc.enumerable,
        get: fgWrapFn(origRtGet, function (target, thisArg, args) {
          var val = Reflect.apply(target, thisArg, args);
          if (matchedMap && matchedMap.get(thisArg) && typeof val === 'string') {
            return val.replace(patternRe, replacement);
          }
          return val;
        })
      });
    }
    var rDesc = Object.getOwnPropertyDescriptor(proto, 'response');
    if (rDesc && rDesc.get) {
      var origRGet = rDesc.get;
      Object.defineProperty(proto, 'response', {
        configurable: true,
        enumerable: rDesc.enumerable,
        get: fgWrapFn(origRGet, function (target, thisArg, args) {
          var val = Reflect.apply(target, thisArg, args);
          if (matchedMap && matchedMap.get(thisArg) && typeof val === 'string') {
            return val.replace(patternRe, replacement);
          }
          return val;
        })
      });
    }
  } catch (e) {}
})();`
  ),

  template(
    'noeval.js',
    ['noeval'],
    `(function () {
  try {
    ${WRAP_HELPER}
    var orig = window.eval;
    if (typeof orig !== 'function') return;
    window.eval = fgWrapFn(orig, function () { return undefined; });
  } catch (e) {}
})();`
  ),

  template(
    'noeval-if.js',
    ['noeval-if', 'prevent-eval-if.js', 'prevent-eval-if'],
    `(function () {
  try {
    ${WRAP_HELPER}
    ${REGEX_HELPER}
    var raw = fgCleanArg('{{1}}', '{{' + '1}}');
    if (!raw) return;
    var matcher = fgParseMatcher(raw);
    var orig = window.eval;
    if (typeof orig !== 'function') return;
    window.eval = fgWrapFn(orig, function (target, thisArg, args) {
      if (fgMatches(String(args[0] || ''), matcher)) return undefined;
      return Reflect.apply(target, thisArg, args);
    });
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
    'set-attr.js',
    ['set-attr', 'trusted-set-attr.js', 'trusted-set-attr'],
    `(function () {
  try {
    var selector = '{{1}}';
    var attr = '{{2}}';
    var val = '{{3}}';
    if (!selector || selector === '{{' + '1}}' || !attr || attr === '{{' + '2}}') return;
    if (val === '{{' + '3}}') val = '';
    function run() {
      var nodes;
      try { nodes = document.querySelectorAll(selector); } catch (e) { return; }
      for (var i = 0; i < nodes.length; i++) {
        nodes[i].setAttribute(attr, val);
      }
    }
    run();
    if (typeof MutationObserver !== 'undefined') {
      new MutationObserver(run).observe(document.documentElement || document, {
        childList: true, subtree: true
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
    var PROTECTED_TAGS = { html: 1, body: 1, head: 1, main: 1, form: 1 };
    var CAPTCHA_SEL = 'iframe[src*="captcha" i],iframe[src*="turnstile" i],iframe[src*="challenge" i],iframe[title*="captcha" i],[class*="captcha" i],[id*="captcha" i],[class*="turnstile" i],[id*="turnstile" i],form,input,button';
    function isSafeToRemove(el) {
      if (!el || el.nodeType !== 1) return false;
      var tag = (el.tagName || '').toLowerCase();
      if (PROTECTED_TAGS[tag]) return false;
      if (tag === 'script' || tag === 'style') return true;
      if (el.children && el.children.length > 0) {
        try { if (el.querySelector(CAPTCHA_SEL)) return false; } catch (e) {}
        return false;
      }
      return true;
    }
    function clean(root) {
      if (!root) return;
      if (lower === '#text') {
        if (typeof document.createTreeWalker !== 'function' || typeof NodeFilter === 'undefined') return;
        var walker = document.createTreeWalker(root.body || root.documentElement || root, NodeFilter.SHOW_TEXT, null);
        var tn;
        while ((tn = walker.nextNode())) {
          if (tn.nodeValue && re.test(tn.nodeValue)) tn.nodeValue = '';
        }
        return;
      }
      if (!root.querySelectorAll) return;
      var nodes;
      try { nodes = root.querySelectorAll(lower); } catch (e) { return; }
      for (var i = 0; i < nodes.length; i++) {
        var el = nodes[i];
        if (!isSafeToRemove(el)) continue;
        if (re.test(el.textContent || '')) {
          el.textContent = '';
          if (el.parentNode) el.parentNode.removeChild(el);
        }
      }
    }
    clean(document);
    if (typeof MutationObserver !== 'undefined') {
      var scheduled = false;
      new MutationObserver(function () {
        if (scheduled) return;
        scheduled = true;
        setTimeout(function () { scheduled = false; clean(document); }, 50);
      }).observe(document.documentElement || document, { childList: true, subtree: true });
    }
  } catch (e) {}
})();`
  ),

  template(
    'trusted-replace-node-text.js',
    ['trusted-replace-node-text', 'replace-node-text.js', 'replace-node-text', 'rpnt.js', 'rpnt'],
    `(function () {
  try {
    ${REGEX_HELPER}
    var nodeName = fgCleanArg('{{1}}', '{{' + '1}}');
    var pattern = fgCleanArg('{{2}}', '{{' + '2}}');
    var replacement = fgCleanArg('{{3}}', '{{' + '3}}');
    if (!nodeName || !pattern) return;
    var re = fgToRegex(pattern);
    var lower = nodeName.toLowerCase();
    var PROTECTED_TAGS = { html: 1, body: 1, head: 1, main: 1, form: 1 };
    function rewrite(root) {
      if (!root) return;
      if (lower === '#text') {
        if (typeof document.createTreeWalker !== 'function' || typeof NodeFilter === 'undefined') return;
        var walker = document.createTreeWalker(root.body || root.documentElement || root, NodeFilter.SHOW_TEXT, null);
        var tn;
        while ((tn = walker.nextNode())) {
          if (tn.nodeValue && re.test(tn.nodeValue)) {
            tn.nodeValue = tn.nodeValue.replace(re, replacement);
          }
        }
        return;
      }
      if (!root.querySelectorAll) return;
      var nodes;
      try { nodes = root.querySelectorAll(lower); } catch (e) { return; }
      for (var i = 0; i < nodes.length; i++) {
        var el = nodes[i];
        var tag = (el.tagName || '').toLowerCase();
        if (PROTECTED_TAGS[tag]) continue;
        // Never overwrite textContent on elements that contain child nodes (e.g. captcha iframes/forms)
        if (tag !== 'script' && el.children && el.children.length > 0) continue;
        var text = el.textContent || '';
        if (re.test(text)) {
          el.textContent = text.replace(re, replacement);
        }
      }
    }
    rewrite(document);
    if (typeof MutationObserver !== 'undefined') {
      var scheduled = false;
      new MutationObserver(function () {
        if (scheduled) return;
        scheduled = true;
        setTimeout(function () { scheduled = false; rewrite(document); }, 50);
      }).observe(document.documentElement || document, { childList: true, subtree: true });
    }
  } catch (e) {}
})();`
  ),

  template(
    'trusted-click-element.js',
    ['trusted-click-element'],
    `(function () {
  try {
    ${REGEX_HELPER}
    var selector = fgCleanArg('{{1}}', '{{' + '1}}');
    var extra = fgCleanArg('{{2}}', '{{' + '2}}');
    var delayArg = fgCleanArg('{{3}}', '{{' + '3}}');
    if (!selector) return;
    var delayMs = parseInt(delayArg, 10);
    if (isNaN(delayMs) || delayMs < 0) delayMs = 0;
    var clicked = false;
    function tryClick() {
      if (clicked) return;
      if (extra && extra.indexOf('cookie:') === 0) {
        if (document.cookie.indexOf(extra.slice(7)) === -1) return;
      }
      var el = null;
      try { el = document.querySelector(selector); } catch (e) {}
      if (el && typeof el.click === 'function') {
        clicked = true;
        try { el.click(); } catch (e) {}
      }
    }
    function start() {
      setTimeout(tryClick, delayMs);
      if (typeof MutationObserver !== 'undefined') {
        var mo = new MutationObserver(function () {
          tryClick();
          if (clicked) mo.disconnect();
        });
        mo.observe(document.documentElement || document, { childList: true, subtree: true });
        setTimeout(function () { try { mo.disconnect(); } catch (e) {} }, 15000);
      }
    }
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', start, { once: true });
    } else {
      start();
    }
  } catch (e) {}
})();`
  ),

  template(
    'spoof-css.js',
    ['spoof-css'],
    `(function () {
  try {
    ${WRAP_HELPER}
    var selector = '{{1}}';
    if (!selector || selector === '{{' + '1}}') return;
    var prop = '{{2}}';
    var val = '{{3}}';
    if (!prop || prop === '{{' + '2}}' || val === '{{' + '3}}') return;
    var origGcs = window.getComputedStyle;
    if (typeof origGcs !== 'function') return;
    function matchesSel(el) {
      try { return el && el.matches && el.matches(selector); } catch (e) { return false; }
    }
    window.getComputedStyle = fgWrapFn(origGcs, function (target, thisArg, args) {
      var res = Reflect.apply(target, thisArg, args);
      if (!res || !matchesSel(args[0]) || typeof Proxy !== 'function') return res;
      return new Proxy(res, {
        get: function (obj, key) {
          if (key === prop) return val;
          if (key === 'getPropertyValue') {
            return function (name) {
              if (name === prop) return val;
              return obj.getPropertyValue(name);
            };
          }
          var v = obj[key];
          return typeof v === 'function' ? v.bind(obj) : v;
        }
      });
    });
  } catch (e) {}
})();`
  ),

  template(
    'prevent-element-src-loading.js',
    ['prevent-element-src-loading'],
    `(function () {
  try {
    ${REGEX_HELPER}
    var tag = fgCleanArg('{{1}}', '{{' + '1}}').toLowerCase();
    var pattern = fgCleanArg('{{2}}', '{{' + '2}}');
    if (!tag || !pattern) return;
    var re = fgToRegex(pattern);
    var map = {
      script: window.HTMLScriptElement,
      img: window.HTMLImageElement,
      iframe: window.HTMLIFrameElement,
      link: window.HTMLLinkElement
    };
    var ctor = map[tag];
    if (!ctor || !ctor.prototype) return;
    var prop = tag === 'link' ? 'href' : 'src';
    var desc = Object.getOwnPropertyDescriptor(ctor.prototype, prop);
    if (!desc || !desc.set || !desc.configurable) return;
    var origSet = desc.set;
    Object.defineProperty(ctor.prototype, prop, {
      configurable: true,
      enumerable: desc.enumerable,
      get: desc.get,
      set: function (v) {
        if (re.test(String(v || ''))) return;
        return origSet.call(this, v);
      }
    });
  } catch (e) {}
})();`
  ),

  template(
    'set-local-storage-item.js',
    ['set-local-storage-item', 'trusted-set-local-storage-item.js', 'trusted-set-local-storage-item'],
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
    ['set-session-storage-item', 'trusted-set-session-storage-item.js', 'trusted-set-session-storage-item'],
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
    'set-cookie.js',
    ['set-cookie', 'set-cookie-reload.js', 'set-cookie-reload', 'trusted-set-cookie.js', 'trusted-set-cookie', 'trusted-set-cookie-reload.js', 'trusted-set-cookie-reload'],
    `(function () {
  try {
    var name = '{{1}}';
    var val = '{{2}}';
    var path = '{{3}}';
    if (!name || name === '{{' + '1}}') return;
    if (val === '{{' + '2}}') val = '';
    if (!path || path === '{{' + '3}}') path = '/';
    document.cookie = name + '=' + val + '; path=' + path + '; SameSite=Lax';
  } catch (e) {}
})();`
  ),

  template(
    'cookie-remover.js',
    ['cookie-remover', 'remove-cookie.js', 'remove-cookie'],
    `(function () {
  try {
    ${REGEX_HELPER}
    var raw = fgCleanArg('{{1}}', '{{' + '1}}');
    var re = fgToRegex(raw);
    var hostParts = (location.hostname || '').split('.');
    function removeMatching() {
      var pairs = document.cookie.split(';');
      for (var i = 0; i < pairs.length; i++) {
        var name = pairs[i].split('=')[0].trim();
        if (!name || !re.test(name)) continue;
        document.cookie = name + '=; Max-Age=0; path=/';
        for (var j = 0; j < hostParts.length - 1; j++) {
          var dom = hostParts.slice(j).join('.');
          document.cookie = name + '=; Max-Age=0; path=/; domain=.' + dom;
        }
      }
    }
    removeMatching();
  } catch (e) {}
})();`
  ),

  template(
    'json-prune.js',
    ['json-prune'],
    `(function () {
  try {
    ${WRAP_HELPER}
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
    JSON.parse = fgWrapFn(origParse, function (target, thisArg, args) {
      return prune(Reflect.apply(target, thisArg, args));
    });
    if (window.Response && window.Response.prototype && window.Response.prototype.json) {
      var origJson = Response.prototype.json;
      Response.prototype.json = fgWrapFn(origJson, function (target, thisArg, args) {
        return Reflect.apply(target, thisArg, args).then(prune);
      });
    }
  } catch (e) {}
})();`
  ),

  template(
    'json-prune-fetch-response.js',
    ['json-prune-fetch-response'],
    `(function () {
  try {
    ${WRAP_HELPER}
    ${REGEX_HELPER}
    var rawProps = fgCleanArg('{{1}}', '{{' + '1}}');
    var reqRaw = fgCleanArg('{{2}}', '{{' + '2}}');
    var urlRaw = fgCleanArg('{{3}}', '{{' + '3}}');
    if (!rawProps) return;
    var props = rawProps.split(/\\s+/);
    var reqs = reqRaw ? reqRaw.split(/\\s+/) : [];
    var urlMatcher = urlRaw ? fgParseMatcher(urlRaw) : null;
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
      var cur = obj;
      for (var i = 0; i < segs.length - 1; i++) {
        if (!cur || typeof cur !== 'object' || !(segs[i] in cur)) return;
        cur = cur[segs[i]];
      }
      if (cur && typeof cur === 'object') delete cur[segs[segs.length - 1]];
    }
    var orig = window.fetch;
    if (typeof orig !== 'function') return;
    window.fetch = fgWrapFn(orig, function (target, thisArg, args) {
      var input = args[0];
      var url = typeof input === 'string' ? input : (input && input.url ? input.url : '');
      if (urlMatcher && !fgMatches(url, urlMatcher)) return Reflect.apply(target, thisArg, args);
      return Reflect.apply(target, thisArg, args).then(function (resp) {
        return resp.clone().json().then(function (data) {
          for (var r = 0; r < reqs.length; r++) {
            if (!hasPath(data, reqs[r])) return resp;
          }
          for (var p = 0; p < props.length; p++) delPath(data, props[p]);
          return new Response(JSON.stringify(data), { status: resp.status, statusText: resp.statusText, headers: resp.headers });
        }).catch(function () { return resp; });
      });
    });
  } catch (e) {}
})();`
  ),

  template(
    'json-prune-xhr-response.js',
    ['json-prune-xhr-response'],
    `(function () {
  try {
    ${WRAP_HELPER}
    ${REGEX_HELPER}
    var rawProps = fgCleanArg('{{1}}', '{{' + '1}}');
    var reqRaw = fgCleanArg('{{2}}', '{{' + '2}}');
    var urlRaw = fgCleanArg('{{3}}', '{{' + '3}}');
    if (!rawProps) return;
    var props = rawProps.split(/\\s+/);
    var reqs = reqRaw ? reqRaw.split(/\\s+/) : [];
    var urlMatcher = urlRaw ? fgParseMatcher(urlRaw) : null;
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
      var cur = obj;
      for (var i = 0; i < segs.length - 1; i++) {
        if (!cur || typeof cur !== 'object' || !(segs[i] in cur)) return;
        cur = cur[segs[i]];
      }
      if (cur && typeof cur === 'object') delete cur[segs[segs.length - 1]];
    }
    function pruneObj(data) {
      if (!data || typeof data !== 'object') return data;
      for (var r = 0; r < reqs.length; r++) {
        if (!hasPath(data, reqs[r])) return data;
      }
      for (var p = 0; p < props.length; p++) delPath(data, props[p]);
      return data;
    }
    var proto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
    if (!proto) return;
    var matchedMap = typeof WeakMap === 'function' ? new WeakMap() : null;
    proto.open = fgWrapFn(proto.open, function (target, thisArg, args) {
      if (matchedMap) matchedMap.set(thisArg, !urlMatcher || fgMatches(String(args[1] || ''), urlMatcher));
      return Reflect.apply(target, thisArg, args);
    });
    var rtDesc = Object.getOwnPropertyDescriptor(proto, 'responseText');
    if (rtDesc && rtDesc.get) {
      Object.defineProperty(proto, 'responseText', {
        configurable: true,
        enumerable: rtDesc.enumerable,
        get: fgWrapFn(rtDesc.get, function (target, thisArg, args) {
          var val = Reflect.apply(target, thisArg, args);
          if (matchedMap && matchedMap.get(thisArg) && typeof val === 'string') {
            try { return JSON.stringify(pruneObj(JSON.parse(val))); } catch (e) {}
          }
          return val;
        })
      });
    }
  } catch (e) {}
})();`
  ),

  template(
    'prevent-bab.js',
    ['prevent-bab', 'bab-defuser.js', 'bab-defuser', 'nobab', 'nobab.js', 'nobab2'],
    `(function () {
  try {
    ${WRAP_HELPER}
    var origTimeout = window.setTimeout;
    if (typeof origTimeout === 'function') {
      window.setTimeout = fgWrapFn(origTimeout, function (target, thisArg, args) {
        var fn = args[0];
        if (typeof fn === 'function' && /bab_elementid|blockAdBlock|fuckAdBlock|adsbox.*offsetHeight|adblock.*detect/i.test(Function.prototype.toString.call(fn))) {
          return Reflect.apply(target, thisArg, [function () {}, args[1]]);
        }
        return Reflect.apply(target, thisArg, args);
      });
    }
    var origEval = window.eval;
    if (typeof origEval === 'function') {
      window.eval = fgWrapFn(origEval, function (target, thisArg, args) {
        var s = args[0];
        if (typeof s === 'string' && /BlockAdBlock|FuckAdBlock|bab_elementid/.test(s)) {
          return undefined;
        }
        return Reflect.apply(target, thisArg, args);
      });
    }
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

  template(
    'window.name-defuser.js',
    ['window.name-defuser'],
    `(function () {
  try {
    if (window === window.top) window.name = '';
  } catch (e) {}
})();`
  ),

  template(
    'overlay-buster.js',
    ['overlay-buster'],
    `(function () {
  try {
    if (window !== window.top) {
      var loc = window.location;
      if (loc.hash === '#overlay-buster') return;
    }
    function unlock() {
      try {
        if (document.documentElement) {
          document.documentElement.style.setProperty('overflow', 'auto', 'important');
        }
        if (document.body) {
          document.body.style.setProperty('overflow', 'auto', 'important');
        }
      } catch (e) {}
    }
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', unlock, { once: true });
    } else {
      unlock();
    }
  } catch (e) {}
})();`
  ),

  template(
    'alert-buster.js',
    ['alert-buster'],
    `(function () {
  try {
    ${WRAP_HELPER}
    var orig = window.alert;
    if (typeof orig === 'function') {
      window.alert = fgWrapFn(orig, function () { return undefined; });
    }
  } catch (e) {}
})();`
  ),

  template(
    'disable-newtab-links.js',
    ['disable-newtab-links'],
    `(function () {
  try {
    document.addEventListener('click', function (ev) {
      var el = ev.target;
      while (el && el !== document) {
        if (el.tagName === 'A' && el.getAttribute('target') === '_blank') {
          el.removeAttribute('target');
          return;
        }
        el = el.parentElement;
      }
    }, true);
  } catch (e) {}
})();`
  ),

  template(
    'no-protected-audience.js',
    ['no-protected-audience'],
    `(function () {
  try {
    if (navigator) {
      ['joinAdInterestGroup', 'leaveAdInterestGroup', 'runAdAuction', 'updateAdInterestGroups'].forEach(function (k) {
        if (typeof navigator[k] === 'function') {
          navigator[k] = function () { return Promise.resolve(); };
        }
      });
    }
  } catch (e) {}
})();`
  ),

  template(
    'no-topics.js',
    ['no-topics'],
    `(function () {
  try {
    if (document && typeof document.browsingTopics === 'function') {
      document.browsingTopics = function () { return Promise.resolve([]); };
    }
  } catch (e) {}
})();`
  ),

  template(
    'call-nothrow.js',
    ['call-nothrow'],
    `(function () {
  try {
    ${WRAP_HELPER}
    var chain = '{{1}}';
    if (!chain || chain === '{{' + '1}}') return;
    var resolved = fgResolveChain(chain);
    if (!resolved) return;
    var orig = resolved.owner[resolved.prop];
    if (typeof orig !== 'function') return;
    resolved.owner[resolved.prop] = fgWrapFn(orig, function (target, thisArg, args) {
      try {
        return Reflect.apply(target, thisArg, args);
      } catch (e) {
        return undefined;
      }
    });
  } catch (e) {}
})();`
  ),

  template(
    'prevent-innerHTML.js',
    ['prevent-innerHTML'],
    `(function () {
  try {
    ${REGEX_HELPER}
    var selector = fgCleanArg('{{1}}', '{{' + '1}}');
    var pattern = fgCleanArg('{{2}}', '{{' + '2}}');
    if (!selector) return;
    var matcher = pattern ? fgParseMatcher(pattern) : null;
    var desc = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
    if (!desc || !desc.set || !desc.configurable) return;
    var origSet = desc.set;
    Object.defineProperty(Element.prototype, 'innerHTML', {
      configurable: true,
      enumerable: desc.enumerable,
      get: desc.get,
      set: function (val) {
        try {
          if (this.matches && this.matches(selector)) {
            if (!matcher || fgMatches(String(val || ''), matcher)) return;
          }
        } catch (e) {}
        return origSet.call(this, val);
      }
    });
  } catch (e) {}
})();`
  ),

  template(
    'href-sanitizer.js',
    ['href-sanitizer'],
    `(function () {
  try {
    var selector = '{{1}}';
    var attr = '{{2}}';
    if (!selector || selector === '{{' + '1}}') return;
    if (!attr || attr === '{{' + '2}}') attr = 'href';
    function sanitize() {
      var nodes;
      try { nodes = document.querySelectorAll(selector); } catch (e) { return; }
      for (var i = 0; i < nodes.length; i++) {
        var el = nodes[i];
        var raw = attr === 'text' ? (el.textContent || '') : (el.getAttribute(attr) || '');
        raw = raw.trim();
        if (/^https?:\\/\\//i.test(raw)) el.setAttribute('href', raw);
      }
    }
    sanitize();
    if (typeof MutationObserver !== 'undefined') {
      new MutationObserver(sanitize).observe(document.documentElement || document, { childList: true, subtree: true });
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
