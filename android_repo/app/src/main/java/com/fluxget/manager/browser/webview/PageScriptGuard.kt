package com.fluxget.manager.browser.webview

import android.webkit.WebView
import androidx.webkit.ScriptHandler
import androidx.webkit.WebViewCompat

object PageScriptGuard {

    private val GUARD_HOSTS = listOf(
        "challenges.cloudflare.com",
        "hcaptcha.com",
        "hcaptcha.net",
        "recaptcha.net",
        "recaptcha.google.com",
        "arkoselabs.com",
        "funcaptcha.com",
        "arkoselabs.cn",
        "geetest.com",
        "geevisit.com",
        "geetest.net",
        "mtcaptcha.com",
        "mtcaptcha.net",
        "friendlycaptcha.com",
        "frcapi.com",
        "awswaf.com",
        "captcha-delivery.com",
        "captchacdn.com",
        "altcha.org"
    )

    private val GUARD_PATHS = listOf("/recaptcha/", "/cdn-cgi/challenge-platform/", "/cdn-cgi/bm/", "/turnstile/", "/hcaptcha/")

    private val PREFIX: String by lazy {
        val hosts = GUARD_HOSTS.joinToString(",") { "'$it'" }
        val paths = GUARD_PATHS.joinToString(",") { "'$it'" }
        "if(!(function(){var h='',p='';" +
            "try{var o=window.origin;if(o&&o!=='null')h=new URL(o).hostname.toLowerCase();}catch(e){}" +
            "try{if(!h)h=String(location.hostname||'').toLowerCase();p=String(location.pathname||'').toLowerCase();}catch(e){}" +
            "var hs=[$hosts];for(var i=0;i<hs.length;i++){if(h===hs[i]||h.endsWith('.'+hs[i]))return true;}" +
            "var ps=[$paths];for(var j=0;j<ps.length;j++){if(p.indexOf(ps[j])!==-1)return true;}" +
            "return false;})()){\n"
    }

    fun wrap(code: String): String = PREFIX + code + "\n}"

    fun add(webView: WebView, code: String, allowedOriginRules: Set<String>): ScriptHandler =
        WebViewCompat.addDocumentStartJavaScript(webView, wrap(code), allowedOriginRules)
}
