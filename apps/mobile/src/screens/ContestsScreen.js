// Contests — the upcoming feed, plus the reminder settings that pair with push.
//
// Native rather than embedded because it is glanceable, it caches usefully, and
// it is where a push notification lands: arriving here from a reminder should
// not mean waiting on a WebView boot.
import React, { useCallback, useEffect, useState } from 'react';
import {
  Linking, RefreshControl, ScrollView, StyleSheet, Text, TouchableOpacity, View,
} from 'react-native';

import { getContests, getNotifySettings, putNotifySettings } from '../api';
import { C, platTint, R } from '../theme';
import {
  Card, Empty, ErrorState, Loading, SectionTitle, StaleBanner, relFuture,
} from '../components/ui';

// Offered lead times, in minutes. The API accepts up to 10 entries.
const LEADS = [
  { m: 15, label: '15m' },
  { m: 60, label: '1h' },
  { m: 180, label: '3h' },
  { m: 1440, label: '1d' },
];

export default function ContestsScreen() {
  const [contests, setContests] = useState(null);
  const [stale, setStale] = useState(false);
  const [cachedAt, setCachedAt] = useState(null);
  const [settings, setSettings] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async (isRefresh) => {
    if (isRefresh) setRefreshing(true); else setLoading(true);
    setError(null);
    try {
      const { data, stale: st, cachedAt: at } = await getContests();
      setContests(data);
      setStale(st);
      setCachedAt(at);
      // Reminder settings are secondary: a failure here must not blank the
      // contest list, which is the reason the screen exists.
      try {
        const ns = await getNotifySettings();
        setSettings(ns.data.settings);
      } catch (e) {
        setSettings(null);
      }
    } catch (e) {
      setError(e);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => { load(false); }, [load]);

  const toggleLead = useCallback(async (minutes) => {
    if (!settings || saving) return;
    const have = settings.leadMinutes || [];
    const next = have.includes(minutes)
      ? have.filter((m) => m !== minutes)
      : [...have, minutes].sort((a, b) => a - b);
    const prev = settings;
    setSettings({ ...settings, leadMinutes: next });
    setSaving(true);
    try {
      const res = await putNotifySettings({ leadMinutes: next });
      setSettings(res.settings);
    } catch (e) {
      setSettings(prev);
    } finally {
      setSaving(false);
    }
  }, [settings, saving]);

  if (loading) return <Loading label="Loading contests…" />;
  if (error) return <ErrorState error={error} onRetry={() => load(false)} />;

  const list = (contests && contests.contests) || [];
  const pushOn = !!(settings && (settings.channels || []).includes('push'));

  return (
    <ScrollView
      contentContainerStyle={s.scroll}
      refreshControl={
        <RefreshControl refreshing={refreshing} onRefresh={() => load(true)} tintColor={C.accent} />
      }
    >
      {stale ? <StaleBanner cachedAt={cachedAt} /> : null}

      <Text style={s.h1}>Contests</Text>
      <Text style={s.sub}>Upcoming across your platforms, soonest first.</Text>

      {list.length === 0 ? (
        <Empty>No upcoming contests found.</Empty>
      ) : list.map((c, i) => (
        <TouchableOpacity
          key={`${c.platform}:${c.contestId}:${i}`}
          activeOpacity={c.url ? 0.6 : 1}
          onPress={() => c.url && Linking.openURL(c.url).catch(() => {})}
          style={s.row}
        >
          <View style={[s.badge, { borderColor: platTint(c.platform) }]}>
            <Text style={[s.badgeText, { color: platTint(c.platform) }]}>
              {String(c.platform || '').slice(0, 2).toUpperCase()}
            </Text>
          </View>
          <View style={s.rowMain}>
            <Text style={s.rowTitle} numberOfLines={2}>{c.name}</Text>
            <Text style={s.rowSub}>
              {c.startsAt ? new Date(c.startsAt).toLocaleString() : ''}
              {c.durationMin ? ` · ${Math.round(c.durationMin / 60)}h` : ''}
            </Text>
          </View>
          <Text style={s.when}>{relFuture(c.startsInMs)}</Text>
        </TouchableOpacity>
      ))}

      <SectionTitle>Reminders</SectionTitle>
      {settings ? (
        <Card>
          <Text style={s.remindHead}>
            Push is {pushOn ? 'on' : 'off'} for this account.
          </Text>
          <Text style={s.remindSub}>
            {pushOn
              ? 'The server sends reminders to your registered devices.'
              : 'Turn push on in Profile, then register this device.'}
          </Text>
          <Text style={s.leadLabel}>REMIND ME BEFORE</Text>
          <View style={s.chips}>
            {LEADS.map((l) => {
              const on = (settings.leadMinutes || []).includes(l.m);
              return (
                <TouchableOpacity
                  key={l.m}
                  onPress={() => toggleLead(l.m)}
                  disabled={saving}
                  activeOpacity={0.7}
                  style={[s.chip, on && s.chipOn]}
                >
                  <Text style={[s.chipText, on && s.chipTextOn]}>{l.label}</Text>
                </TouchableOpacity>
              );
            })}
          </View>
        </Card>
      ) : (
        <Empty>Reminder settings unavailable offline.</Empty>
      )}
    </ScrollView>
  );
}

const s = StyleSheet.create({
  scroll: { padding: 18, paddingBottom: 48 },
  h1: { color: C.text, fontSize: 28, fontWeight: '800', letterSpacing: -0.5 },
  sub: { color: C.dim, fontSize: 13, marginTop: 3, marginBottom: 14 },

  row: {
    flexDirection: 'row', alignItems: 'center',
    backgroundColor: C.surface, borderWidth: 1, borderColor: C.line,
    borderRadius: R.md, padding: 12, marginBottom: 8,
  },
  badge: {
    width: 36, height: 36, borderRadius: 9, borderWidth: 1,
    alignItems: 'center', justifyContent: 'center', marginRight: 11,
  },
  badgeText: { fontWeight: '800', fontSize: 12 },
  rowMain: { flex: 1, paddingRight: 8 },
  rowTitle: { color: C.text, fontSize: 14.5, fontWeight: '600' },
  rowSub: { color: C.faint, fontSize: 11.5, marginTop: 3 },
  when: { color: C.accent, fontSize: 12.5, fontWeight: '700' },

  remindHead: { color: C.text, fontSize: 14, fontWeight: '600' },
  remindSub: { color: C.dim, fontSize: 12.5, marginTop: 4, lineHeight: 17 },
  leadLabel: {
    color: C.faint, fontSize: 10, fontWeight: '800',
    letterSpacing: 1.2, marginTop: 16,
  },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 9 },
  chip: {
    borderWidth: 1, borderColor: C.line2, borderRadius: 999,
    paddingVertical: 7, paddingHorizontal: 15,
  },
  chipOn: { backgroundColor: C.accentSoft, borderColor: C.accentLine },
  chipText: { color: C.dim, fontSize: 13, fontWeight: '600' },
  chipTextOn: { color: C.accent },
});
