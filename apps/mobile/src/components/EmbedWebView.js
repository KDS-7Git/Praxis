// The web app, rendered inside a native tab without its own chrome.
//
// This is the half of the hybrid split that is deliberately NOT reimplemented:
// the markdown renderer, server-rendered TikZ figures, language tabs, the code
// editor and the judge are substantial and already correct. Rebuilding them in
// React Native would mean maintaining two renderers that drift.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator, Linking, StyleSheet, Text, TouchableOpacity, View,
} from 'react-native';
import { WebView } from 'react-native-webview';

import { API_BASE, embedUrl } from '../config';
import { getUserId, onUserChange } from '../session';
import { C, R } from '../theme';
import { useNetwork } from './ui';

/**
 * Script run before the page's own scripts.
 *
 * The SPA reads `localStorage.praxis_user` synchronously at boot to build its
 * `X-Praxis-User` header, so this has to land before app.js executes —
 * `injectedJavaScript` (which runs after load) would be too late and the first
 * render would use the wrong profile.
 */
function sessionScript(userId) {
  return `
    (function () {
      try {
        localStorage.setItem('praxis_user', ${JSON.stringify(String(userId))});
        // The native shell is dark; forcing the theme avoids a white flash and
        // keeps the embedded view consistent with the tabs around it.
        localStorage.setItem('praxis_theme', 'dark');
      } catch (e) {}
    })();
    true;
  `;
}

export default function EmbedWebView({ route, onNavigate }) {
  const ref = useRef(null);
  const online = useNetwork();
  const [userId, setUser] = useState(getUserId());
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(null);
  // Bumping this remounts the WebView, which is how a profile switch takes
  // effect: the injected script only runs on a fresh document.
  const [epoch, setEpoch] = useState(0);

  useEffect(() => onUserChange((id) => {
    setUser(id);
    setEpoch((n) => n + 1);
  }), []);

  const reload = useCallback(() => {
    setFailed(null);
    setLoading(true);
    setEpoch((n) => n + 1);
  }, []);

  // External links (a problem on Codeforces, a cp-algorithms article) belong in
  // the real browser; anything on our own origin stays in the WebView.
  const onShouldStart = useCallback((req) => {
    const url = req.url || '';
    if (url.startsWith(API_BASE) || url.startsWith('about:') || url.startsWith('data:')) return true;
    if (/^https?:/i.test(url)) {
      Linking.openURL(url).catch(() => {});
      return false;
    }
    return true;
  }, []);

  if (failed) {
    return (
      <View style={s.center}>
        <Text style={s.errTitle}>{online === false ? 'No connection' : "Couldn't load"}</Text>
        <Text style={s.muted}>
          {online === false
            ? 'This screen is the live web app, so it needs a connection.'
            : String(failed)}
        </Text>
        <Text style={s.faint}>{API_BASE}</Text>
        <TouchableOpacity style={s.btn} onPress={reload} activeOpacity={0.8}>
          <Text style={s.btnText}>Try again</Text>
        </TouchableOpacity>
      </View>
    );
  }

  return (
    <View style={s.fill}>
      <WebView
        key={`${userId}:${route}:${epoch}`}
        ref={ref}
        source={{ uri: embedUrl(route) }}
        injectedJavaScriptBeforeContentLoaded={sessionScript(userId)}
        onShouldStartLoadWithRequest={onShouldStart}
        onLoadEnd={() => setLoading(false)}
        onError={(e) => setFailed((e.nativeEvent && e.nativeEvent.description) || 'load error')}
        onHttpError={(e) => {
          const st = e.nativeEvent && e.nativeEvent.statusCode;
          // Sub-resource 404s surface here too; only fail on the document.
          if (st && st >= 400 && e.nativeEvent.url === embedUrl(route)) setFailed(`HTTP ${st}`);
        }}
        onNavigationStateChange={(st) => onNavigate && onNavigate(st)}
        // The article renderer measures against the viewport, and the code lab
        // needs a real keyboard-aware viewport.
        style={s.web}
        containerStyle={s.fill}
        // Matches the SPA's own background so there is no white flash on load.
        backgroundColor={C.bg}
        allowsBackForwardNavigationGestures
        domStorageEnabled
        javaScriptEnabled
        // The judge and figure endpoints can take a few seconds; keep the
        // process alive rather than showing a blank frame.
        cacheEnabled
        startInLoadingState={false}
        // Android: without this, `http://` origins are blocked in release-ish
        // builds and the LAN dev server silently fails to load.
        mixedContentMode="always"
      />
      {loading ? (
        <View style={s.overlay} pointerEvents="none">
          <ActivityIndicator color={C.accent} size="large" />
        </View>
      ) : null}
    </View>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1, backgroundColor: C.bg },
  web: { flex: 1, backgroundColor: C.bg },
  overlay: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center', justifyContent: 'center', backgroundColor: C.bg,
  },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 28, backgroundColor: C.bg },
  errTitle: { color: C.crit, fontSize: 17, fontWeight: '700' },
  muted: { color: C.dim, marginTop: 10, fontSize: 14, textAlign: 'center', lineHeight: 19 },
  faint: { color: C.faint, marginTop: 8, fontSize: 12 },
  btn: {
    marginTop: 20, backgroundColor: C.accent, paddingVertical: 11,
    paddingHorizontal: 24, borderRadius: R.sm,
  },
  btnText: { color: C.bg, fontWeight: '700' },
});
