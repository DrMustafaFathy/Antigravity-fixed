package com.fluxget.manager.browser.delegates

import com.fluxget.manager.R
import com.fluxget.manager.browser.MainActivity
import com.fluxget.manager.browser.adblock.AdBlockManager
import com.fluxget.manager.browser.dialogs.PopupAlertRequest
import com.fluxget.manager.browser.webview.FluxGetWebViewClient
import com.fluxget.manager.ui.showFluxGetDestinationSnackbar
import android.net.Uri

private const val DOUBLE_FIRE_POPUP_DROP_MS = 1_500L
private const val FOLLOWUP_POPUP_GUARD_WINDOW_MS = 90_000L

internal fun MainActivity.showPopupAlertDialog(
    newUrl: String,
    isIncognito: Boolean,
    sourceTabId: String? = null,
    isUserGesture: Boolean = false,
    anchorHitUrl: String? = null
) {
    if (uiState.isFullscreen && !isUserGesture) return
    val sourceTab = tabManager.find(sourceTabId) ?: tabManager.activeTab
    val sourceUrl = sourceTab?.webView?.url

    // Block known ad/popunder targets via adblock-rust $popup rules (with fallback when native is absent)
    if (AdBlockManager.shouldBlockPopup(applicationContext, sourceUrl, newUrl)) {
        return
    }

    val sameOrigin = isSameOrigin(sourceUrl, newUrl)
    val matchesAnchorHit = isUserGesture && isSameBaseHost(anchorHitUrl, newUrl)

    val sourceHost = sourceUrl
        ?.let { Uri.parse(it).host?.takeIf { h -> h.isNotEmpty() } ?: it }
        ?: getString(R.string.popup_alert_source_unknown)

    val onAllow: () -> Unit = {
        val uri = Uri.parse(newUrl)
        val scheme = uri.scheme?.lowercase()
        val activeWebView = tabManager.activeTab?.webView
        val client = activeWebView?.webViewClient as? FluxGetWebViewClient
        if ((scheme == "http" || scheme == "https") && !isUserGesture && !sameOrigin) {
            if (client == null || !client.tryOpenInApp(activeWebView, uri)) {
                openNewTab(isIncognito = isIncognito, url = newUrl, openerTabId = sourceTabId)
            }
        } else {
            openNewTab(isIncognito = isIncognito, url = newUrl, openerTabId = sourceTabId)
        }
    }

    // Real visible <a href target="_blank"> links (e.g. download buttons) and immune/auth destinations
    // always open immediately without interruption.
    if (matchesAnchorHit || (isUserGesture && AdBlockManager.isImmuneOrAuthHost(newUrl))) {
        onAllow()
        return
    }

    // Multi-step popunder protection: if this page already triggered a blocked popup recently,
    // a follow-up non-anchor JS popup is likely a rotating 2nd/3rd popunder.
    // - Same-tap double-fire (< 1.5s): drop silently.
    // - Later non-anchor JS popup (<= 90s): hold behind a compact snackbar so a rare JS-only
    //   download button can still be opened in one tap without hijacking the screen.
    if (isUserGesture) {
        val msSinceBlocked = AdBlockManager.msSinceLastBlockedPopup(sourceUrl)
        if (msSinceBlocked != null && msSinceBlocked <= FOLLOWUP_POPUP_GUARD_WINDOW_MS) {
            if (msSinceBlocked < DOUBLE_FIRE_POPUP_DROP_MS) {
                return
            }
            uiState.popupAlertRequest = null
            showFluxGetDestinationSnackbar(
                message = getString(R.string.popup_alert_snackbar_message, sourceHost),
                destination = newUrl,
                actionLabel = getString(R.string.popup_alert_snackbar_action),
                onAction = onAllow
            )
            return
        }
        onAllow()
        return
    }

    if (prefs.getString("popup_alert_style", "dialog") == "snackbar") {
        uiState.popupAlertRequest = null
        showFluxGetDestinationSnackbar(
            message = getString(R.string.popup_alert_snackbar_message, sourceHost),
            destination = newUrl,
            actionLabel = getString(R.string.popup_alert_snackbar_action),
            onAction = onAllow
        )
        return
    }

    uiState.popupAlertRequest = PopupAlertRequest(
        sourceHost = sourceHost,
        newUrl = newUrl,
        onAllow = onAllow
    )
}

private fun isSameBaseHost(firstUrl: String?, secondUrl: String?): Boolean {
    if (firstUrl.isNullOrBlank() || secondUrl.isNullOrBlank()) return false
    return runCatching {
        val a = Uri.parse(firstUrl)
        val b = Uri.parse(secondUrl)
        val aScheme = a.scheme?.lowercase() ?: return false
        val bScheme = b.scheme?.lowercase() ?: return false
        if ((aScheme != "http" && aScheme != "https") || (bScheme != "http" && bScheme != "https")) return false
        val aHost = a.host?.lowercase()?.removePrefix("www.")?.takeIf { it.isNotEmpty() } ?: return false
        val bHost = b.host?.lowercase()?.removePrefix("www.")?.takeIf { it.isNotEmpty() } ?: return false
        if (aHost == bHost) return true
        val aParts = aHost.split('.')
        val bParts = bHost.split('.')
        val aBase = if (aParts.size <= 2) aHost else aParts.takeLast(2).joinToString(".")
        val bBase = if (bParts.size <= 2) bHost else bParts.takeLast(2).joinToString(".")
        aBase == bBase
    }.getOrDefault(false)
}

private fun isSameOrigin(sourceUrl: String?, targetUrl: String): Boolean {
    val source = sourceUrl?.let { Uri.parse(it) } ?: return false
    val target = Uri.parse(targetUrl)
    val sourceScheme = source.scheme?.lowercase() ?: return false
    val targetScheme = target.scheme?.lowercase() ?: return false
    if (sourceScheme != targetScheme || (sourceScheme != "http" && sourceScheme != "https")) return false
    val sourceHost = source.host?.lowercase()?.takeIf { it.isNotEmpty() } ?: return false
    val targetHost = target.host?.lowercase()?.takeIf { it.isNotEmpty() } ?: return false
    return sourceHost == targetHost && effectivePort(source, sourceScheme) == effectivePort(target, targetScheme)
}

private fun effectivePort(uri: Uri, scheme: String): Int =
    uri.port.takeIf { it != -1 } ?: if (scheme == "https") 443 else 80
