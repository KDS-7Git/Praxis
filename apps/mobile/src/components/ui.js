// Shared presentational pieces and the network hook.
import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator, StyleSheet, Text, TouchableOpacity, View,
} from 'react-native';
import NetInfo from '@react-native-community/netinfo';

import { API_BASE } from '../config';
import { C, R } from '../theme';

/** Live connectivity. `null` while undetermined, so callers can avoid a flash. */
export function useNetwork() {
  const [online, setOnline] = useState(null);
  useEffect(() => NetInfo.addEventListener((s) => {
    setOnline(s.isConnected !== false && s.isInternetReachable !== false);
  }), []);
  return online;
}

export function Loading({ label }) {
  return (
    <View style={s.center}>
      <ActivityIndicator color={C.accent} size="large" />
      <Text style={s.muted}>{label || 'Loading…'}</Text>
    </View>
  );
}

/**
 * The failure state. Distinguishes "cannot reach the server" from "the server
 * refused", because the fix is different: one is a wrong API_BASE or no signal,
 * the other is a real error worth reporting.
 */
export function ErrorState({ error, onRetry }) {
  const offline = error && error.offline;
  return (
    <View style={s.center}>
      <Text style={s.errTitle}>{offline ? 'No connection' : 'Something went wrong'}</Text>
      <Text style={[s.muted, s.mid]}>
        {String((error && error.message) || error || 'Unknown error')}
      </Text>
      {offline ? (
        <Text style={[s.faint, s.mid]}>
          Nothing cached for this screen yet.{'\n'}API_BASE = {API_BASE}
        </Text>
      ) : null}
      {onRetry ? (
        <TouchableOpacity style={s.btn} onPress={onRetry} activeOpacity={0.8}>
          <Text style={s.btnText}>Try again</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

/** Shown above content that came off disk rather than the network. */
export function StaleBanner({ cachedAt, queued }) {
  const when = cachedAt ? new Date(cachedAt) : null;
  const ago = when ? relPast(Date.now() - when.getTime()) : null;
  return (
    <View style={s.stale}>
      <View style={s.staleDot} />
      <Text style={s.staleText}>
        Offline — showing {ago ? `data from ${ago}` : 'saved data'}
        {queued ? ` · ${queued} change${queued === 1 ? '' : 's'} waiting to sync` : ''}
      </Text>
    </View>
  );
}

export function Card({ children, style }) {
  return <View style={[s.card, style]}>{children}</View>;
}

export function SectionTitle({ children, note }) {
  return (
    <View style={s.secWrap}>
      <Text style={s.sec}>{children}</Text>
      {note ? <Text style={s.secNote}>{note}</Text> : null}
    </View>
  );
}

export function Empty({ children }) {
  return <Text style={s.empty}>{children}</Text>;
}

export function relPast(ms) {
  if (ms == null) return '';
  const m = Math.round(ms / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

export function relFuture(ms) {
  if (ms == null) return '';
  if (ms <= 0) return 'now';
  const m = Math.floor(ms / 60000);
  const h = Math.floor(m / 60);
  const d = Math.floor(h / 24);
  if (d > 0) return `in ${d}d ${h % 24}h`;
  if (h > 0) return `in ${h}h ${m % 60}m`;
  return `in ${m}m`;
}

const s = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 28 },
  muted: { color: C.dim, marginTop: 10, fontSize: 14 },
  faint: { color: C.faint, fontSize: 12 },
  mid: { textAlign: 'center', marginTop: 8, lineHeight: 18 },

  errTitle: { color: C.crit, fontSize: 17, fontWeight: '700' },
  btn: {
    marginTop: 20, backgroundColor: C.accent, paddingVertical: 11,
    paddingHorizontal: 24, borderRadius: R.sm,
  },
  btnText: { color: C.bg, fontWeight: '700' },

  stale: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    backgroundColor: 'rgba(240,180,41,.10)', borderColor: 'rgba(240,180,41,.35)',
    borderWidth: 1, borderRadius: R.sm, paddingVertical: 8, paddingHorizontal: 12,
    marginBottom: 14,
  },
  staleDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: C.warn },
  staleText: { color: C.warn, fontSize: 12.5, flex: 1 },

  card: {
    backgroundColor: C.surface, borderWidth: 1, borderColor: C.line,
    borderRadius: R.md, padding: 14,
  },
  secWrap: {
    flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between',
    marginTop: 26, marginBottom: 10,
  },
  sec: { color: C.text, fontSize: 15, fontWeight: '700', letterSpacing: 0.2 },
  secNote: { color: C.faint, fontSize: 12 },
  empty: { color: C.faint, fontSize: 13.5, fontStyle: 'italic', paddingVertical: 8 },
});
