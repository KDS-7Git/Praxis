import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Linking,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { getOverview, getContests, API_BASE } from './src/api';

// ── palette (matches the web app) ─────────────────────────────────────────
const C = {
  bg: '#0D1117',
  surface: '#151B23',
  accent: '#5BC5FF',
  text: '#E7EEF6',
  muted: '#9AA7B4',
  line: '#243040',
};

// Per-platform accent colours, mirroring apps/web/app.js `platColor`.
const platColor = {
  codeforces: '#5A82F0',
  atcoder: '#E0872E',
  leetcode: '#FFA116',
  github: '#8892A0',
  gfg: '#37A860',
  lab: '#AC94FA',
};

// Codeforces-style rating → colour (mirrors web `rankColor`).
function rankColor(r) {
  if (r == null) return C.muted;
  if (r < 1200) return '#8892A0';
  if (r < 1400) return '#37A860';
  if (r < 1600) return '#14B0A6';
  if (r < 1900) return '#5A82F0';
  if (r < 2100) return '#B45CE0';
  if (r < 2400) return '#E0872E';
  return '#F05050';
}

function relFuture(ms) {
  if (ms == null) return '';
  if (ms <= 0) return 'now';
  const m = Math.floor(ms / 60000);
  const h = Math.floor(m / 60);
  const d = Math.floor(h / 24);
  if (d > 0) return `in ${d}d ${h % 24}h`;
  if (h > 0) return `in ${h}h ${m % 60}m`;
  return `in ${m}m`;
}

// ── shared bits ───────────────────────────────────────────────────────────
function Loading({ label }) {
  return (
    <View style={styles.center}>
      <ActivityIndicator color={C.accent} size="large" />
      <Text style={styles.muted}>{label || 'Loading…'}</Text>
    </View>
  );
}

function ErrorState({ error, onRetry }) {
  return (
    <View style={styles.center}>
      <Text style={styles.errTitle}>Couldn't reach the API</Text>
      <Text style={[styles.muted, styles.errMsg]}>{String(error && error.message ? error.message : error)}</Text>
      <Text style={[styles.faint, styles.errMsg]}>API_BASE = {API_BASE}</Text>
      <TouchableOpacity style={styles.btn} onPress={onRetry}>
        <Text style={styles.btnText}>Retry</Text>
      </TouchableOpacity>
    </View>
  );
}

// ── Dashboard tab ─────────────────────────────────────────────────────────
function Dashboard() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async (isRefresh) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    setError(null);
    try {
      const ov = await getOverview();
      setData(ov);
    } catch (e) {
      setError(e);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    load(false);
  }, [load]);

  if (loading) return <Loading label="Loading dashboard…" />;
  if (error) return <ErrorState error={error} onRetry={() => load(false)} />;

  const platforms = (data && data.platforms) || [];
  const tiles = [
    { v: data.solvedCount, l: 'Solved' },
    { v: data.totalSubmissions, l: 'Submissions' },
    { v: data.currentStreak, l: 'Current streak', sub: `longest ${data.longestStreak}d` },
    { v: data.activeDays, l: 'Active days' },
  ];

  return (
    <ScrollView
      contentContainerStyle={styles.scroll}
      refreshControl={
        <RefreshControl refreshing={refreshing} onRefresh={() => load(true)} tintColor={C.accent} />
      }
    >
      <Text style={styles.h1}>Dashboard</Text>
      <Text style={styles.sub}>Your whole coding life, across every connected platform.</Text>

      <View style={styles.tileRow}>
        {tiles.map((t, i) => (
          <View key={i} style={styles.tile}>
            <Text style={styles.tileVal}>{t.v != null ? t.v : '—'}</Text>
            <Text style={styles.tileLabel}>{t.l}</Text>
            {t.sub ? <Text style={styles.faint}>{t.sub}</Text> : null}
          </View>
        ))}
      </View>

      <Text style={styles.h2}>Platforms</Text>
      <View style={styles.chipWrap}>
        {platforms.length === 0 ? (
          <Text style={styles.muted}>No platforms connected yet.</Text>
        ) : (
          platforms.map((p, i) => (
            <View key={i} style={styles.chip}>
              <View
                style={[
                  styles.dot,
                  { backgroundColor: p.status === 'ok' ? '#37A860' : '#F05050' },
                ]}
              />
              <Text style={[styles.chipPlat, { color: platColor[p.platform] || C.text }]}>
                {p.platform}
              </Text>
              <Text style={styles.chipHandle}> {p.handle}</Text>
              {p.rating != null ? (
                <Text style={[styles.chipRating, { color: rankColor(p.rating) }]}> · {p.rating}</Text>
              ) : null}
            </View>
          ))
        )}
      </View>
    </ScrollView>
  );
}

// ── Contests tab ──────────────────────────────────────────────────────────
function Contests() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async (isRefresh) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    setError(null);
    try {
      const d = await getContests();
      setData(d);
    } catch (e) {
      setError(e);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    load(false);
  }, [load]);

  if (loading) return <Loading label="Loading contests…" />;
  if (error) return <ErrorState error={error} onRetry={() => load(false)} />;

  const contests = (data && data.contests) || [];

  return (
    <ScrollView
      contentContainerStyle={styles.scroll}
      refreshControl={
        <RefreshControl refreshing={refreshing} onRefresh={() => load(true)} tintColor={C.accent} />
      }
    >
      <Text style={styles.h1}>Contest radar</Text>
      <Text style={styles.sub}>Upcoming contests across your platforms, soonest first.</Text>

      {contests.length === 0 ? (
        <Text style={[styles.muted, { marginTop: 16 }]}>No upcoming contests found.</Text>
      ) : (
        contests.map((c, i) => (
          <TouchableOpacity
            key={i}
            activeOpacity={c.url ? 0.6 : 1}
            onPress={() => c.url && Linking.openURL(c.url)}
            style={styles.contestRow}
          >
            <View
              style={[
                styles.platBadge,
                { borderColor: platColor[c.platform] || C.accent },
              ]}
            >
              <Text style={[styles.platBadgeText, { color: platColor[c.platform] || C.accent }]}>
                {String(c.platform || '').slice(0, 2).toUpperCase()}
              </Text>
            </View>
            <View style={styles.contestMain}>
              <Text style={styles.contestName} numberOfLines={2}>
                {c.name}
              </Text>
              {c.startsAt ? (
                <Text style={styles.faint}>{new Date(c.startsAt).toLocaleString()}</Text>
              ) : null}
            </View>
            <Text style={styles.contestWhen}>{relFuture(c.startsInMs)}</Text>
          </TouchableOpacity>
        ))
      )}
    </ScrollView>
  );
}

// ── App shell with simple state-based tab switching ───────────────────────
const TABS = [
  { key: 'dashboard', label: 'Dashboard', icon: '▦' },
  { key: 'contests', label: 'Contests', icon: '◷' },
];

export default function App() {
  const [tab, setTab] = useState('dashboard');

  return (
    <View style={styles.app}>
      <StatusBar style="light" />
      <View style={styles.header}>
        <Text style={styles.brand}>
          Prax<Text style={{ color: C.accent }}>is</Text>
        </Text>
        <Text style={styles.faint}>developer dashboard</Text>
      </View>

      <View style={styles.body}>
        {tab === 'dashboard' ? <Dashboard /> : <Contests />}
      </View>

      <View style={styles.tabBar}>
        {TABS.map((t) => {
          const on = t.key === tab;
          return (
            <TouchableOpacity
              key={t.key}
              style={styles.tabBtn}
              onPress={() => setTab(t.key)}
              activeOpacity={0.7}
            >
              <Text style={[styles.tabIcon, on && styles.tabOn]}>{t.icon}</Text>
              <Text style={[styles.tabLabel, on && styles.tabOn]}>{t.label}</Text>
            </TouchableOpacity>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  app: { flex: 1, backgroundColor: C.bg },
  header: {
    paddingTop: 54,
    paddingHorizontal: 20,
    paddingBottom: 12,
    borderBottomWidth: 1,
    borderBottomColor: C.line,
    backgroundColor: C.bg,
  },
  brand: { color: C.text, fontSize: 22, fontWeight: '700', letterSpacing: 0.5 },
  body: { flex: 1 },
  scroll: { padding: 20, paddingBottom: 40 },

  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  muted: { color: C.muted, marginTop: 10, fontSize: 14 },
  faint: { color: C.muted, fontSize: 12, opacity: 0.85 },

  h1: { color: C.text, fontSize: 26, fontWeight: '700' },
  h2: { color: C.text, fontSize: 16, fontWeight: '600', marginTop: 24, marginBottom: 10 },
  sub: { color: C.muted, fontSize: 14, marginTop: 4 },

  tileRow: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', marginTop: 20 },
  tile: {
    width: '48%',
    backgroundColor: C.surface,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: C.line,
    padding: 16,
    marginBottom: 12,
  },
  tileVal: { color: C.accent, fontSize: 30, fontWeight: '700' },
  tileLabel: { color: C.text, fontSize: 13, marginTop: 4 },

  chipWrap: { flexDirection: 'row', flexWrap: 'wrap' },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: C.surface,
    borderWidth: 1,
    borderColor: C.line,
    borderRadius: 20,
    paddingVertical: 6,
    paddingHorizontal: 12,
    marginRight: 8,
    marginBottom: 8,
  },
  dot: { width: 8, height: 8, borderRadius: 4, marginRight: 8 },
  chipPlat: { fontWeight: '700', fontSize: 13 },
  chipHandle: { color: C.text, fontSize: 13 },
  chipRating: { fontSize: 13, fontWeight: '600' },

  contestRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: C.surface,
    borderWidth: 1,
    borderColor: C.line,
    borderRadius: 12,
    padding: 14,
    marginTop: 12,
  },
  platBadge: {
    width: 38,
    height: 38,
    borderRadius: 9,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 12,
  },
  platBadgeText: { fontWeight: '700', fontSize: 13 },
  contestMain: { flex: 1, paddingRight: 8 },
  contestName: { color: C.text, fontSize: 15, fontWeight: '600' },
  contestWhen: { color: C.accent, fontSize: 13, fontWeight: '600' },

  errTitle: { color: '#F05050', fontSize: 16, fontWeight: '700' },
  errMsg: { textAlign: 'center', marginTop: 6 },
  btn: {
    marginTop: 18,
    backgroundColor: C.accent,
    paddingVertical: 10,
    paddingHorizontal: 22,
    borderRadius: 10,
  },
  btnText: { color: C.bg, fontWeight: '700' },

  tabBar: {
    flexDirection: 'row',
    borderTopWidth: 1,
    borderTopColor: C.line,
    backgroundColor: C.surface,
    paddingBottom: 22,
    paddingTop: 8,
  },
  tabBtn: { flex: 1, alignItems: 'center', paddingVertical: 4 },
  tabIcon: { color: C.muted, fontSize: 20 },
  tabLabel: { color: C.muted, fontSize: 11, marginTop: 2 },
  tabOn: { color: C.accent },
});
