// Profile — identity, notification channels, and this device's push registration.
import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert, RefreshControl, ScrollView, StyleSheet, Text, TouchableOpacity, View,
} from 'react-native';

import {
  API_BASE, deleteDevice, getDevices, getNotifySettings, getOverview,
  getUsers, putNotifySettings, sendTestNotification,
} from '../api';
import { getUserId, setUserId } from '../session';
import { clearCache } from '../storage';
import { PUSH_STATES, registerForPush } from '../push';
import { C, R, rankColor } from '../theme';
import {
  Card, Empty, ErrorState, Loading, SectionTitle, relPast,
} from '../components/ui';

// `console` is a server-side sink, not something a phone can opt into.
const CHANNELS = ['push', 'telegram', 'email'];

export default function ProfileScreen() {
  const [uid, setUid] = useState(getUserId());
  const [users, setUsers] = useState([]);
  const [overview, setOverview] = useState(null);
  const [settings, setSettings] = useState(null);
  const [providers, setProviders] = useState(null);
  const [notifyError, setNotifyError] = useState(null);
  const [devices, setDevices] = useState([]);
  const [transports, setTransports] = useState([]);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [pushState, setPushState] = useState(PUSH_STATES.IDLE);
  const [pushMsg, setPushMsg] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (isRefresh) => {
    if (isRefresh) setRefreshing(true); else setLoading(true);
    setError(null);
    try {
      // Only the overview is load-bearing. Everything else degrades to a
      // labelled gap, because a profile whose notification config is missing is
      // still a profile worth showing — and /api/notify/settings 404s outright
      // for an id that has tracker data but no row in `users`.
      const [ov, ns, dv, us] = await Promise.all([
        getOverview(),
        getNotifySettings().then((r) => r.data).catch((e) => ({ _error: e })),
        getDevices().catch(() => ({ devices: [], transports: [] })),
        getUsers().catch(() => ({ users: [] })),
      ]);
      setOverview(ov.data);
      setSettings(ns._error ? null : ns.settings);
      setProviders(ns._error ? null : ns.providers);
      setNotifyError(ns._error ? String(ns._error.message || ns._error) : null);
      setDevices(dv.devices || []);
      setTransports(dv.transports || []);
      setUsers(us.users || []);
    } catch (e) {
      setError(e);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => { load(false); }, [load]);

  const switchUser = useCallback(async (id) => {
    if (id === uid) return;
    await setUserId(id);
    // The old profile's cached responses must not survive the switch, or the
    // next offline open would show someone else's plan.
    await clearCache(uid);
    setUid(id);
    load(true);
  }, [uid, load]);

  const toggleChannel = useCallback(async (ch) => {
    if (!settings || busy) return;
    const have = settings.channels || [];
    const next = have.includes(ch) ? have.filter((c) => c !== ch) : [...have, ch];
    const prev = settings;
    setSettings({ ...settings, channels: next });
    setBusy(true);
    try {
      const res = await putNotifySettings({ channels: next });
      setSettings(res.settings);
    } catch (e) {
      setSettings(prev);
      Alert.alert('Could not save', String(e.message || e));
    } finally {
      setBusy(false);
    }
  }, [settings, busy]);

  const doRegister = useCallback(async () => {
    setBusy(true);
    setPushMsg('');
    const res = await registerForPush();
    setPushState(res.state);
    setPushMsg(res.error || (res.token ? `Registered ${res.token.slice(-12)}` : ''));
    if (res.state === PUSH_STATES.GRANTED) {
      try {
        const dv = await getDevices();
        setDevices(dv.devices || []);
        setTransports(dv.transports || []);
      } catch (e) { /* the registration still succeeded */ }
    }
    setBusy(false);
  }, []);

  const doTest = useCallback(async () => {
    setBusy(true);
    try {
      const res = await sendTestNotification(['push']);
      const lines = (res.results || []).map(
        (r) => `${r.channel}: ${r.ok ? 'sent' : `failed — ${r.error || 'unknown'}`}`,
      );
      Alert.alert('Test notification', lines.join('\n') || 'No channels responded.');
    } catch (e) {
      Alert.alert('Test failed', String(e.message || e));
    } finally {
      setBusy(false);
    }
  }, []);

  const removeDevice = useCallback((d) => {
    Alert.alert('Remove device', `Stop sending push to ${d.label || d.token}?`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Remove',
        style: 'destructive',
        onPress: async () => {
          try {
            await deleteDevice(d.id);
            setDevices((list) => list.filter((x) => x.id !== d.id));
          } catch (e) {
            Alert.alert('Could not remove', String(e.message || e));
          }
        },
      },
    ]);
  }, []);

  if (loading) return <Loading label="Loading profile…" />;
  if (error) return <ErrorState error={error} onRetry={() => load(false)} />;

  const me = users.find((u) => u.id === uid);
  const pushProvider = providers && providers.push;

  return (
    <ScrollView
      contentContainerStyle={s.scroll}
      refreshControl={
        <RefreshControl refreshing={refreshing} onRefresh={() => load(true)} tintColor={C.accent} />
      }
    >
      <Text style={s.h1}>Profile</Text>
      <Text style={s.sub}>{me ? me.displayName || `User ${uid}` : `User ${uid}`}</Text>

      {overview ? (
        <View style={s.tiles}>
          {[
            { v: overview.solvedCount, l: 'Solved' },
            { v: overview.currentStreak, l: 'Streak' },
            { v: overview.activeDays, l: 'Active days' },
            { v: `${overview.acceptanceRate}%`, l: 'Acceptance' },
          ].map((t, i) => (
            <View key={i} style={s.tile}>
              <Text style={s.tileVal}>{t.v ?? '—'}</Text>
              <Text style={s.tileLabel}>{t.l}</Text>
            </View>
          ))}
        </View>
      ) : null}

      {overview && overview.platforms && overview.platforms.length ? (
        <>
          <SectionTitle>Platforms</SectionTitle>
          <View style={s.chips}>
            {overview.platforms.map((p) => (
              <View key={p.id} style={s.platChip}>
                <View style={[s.dot, { backgroundColor: p.status === 'ok' ? C.good : C.crit }]} />
                <Text style={s.platName}>{p.handle}</Text>
                {p.rating != null ? (
                  <Text style={[s.platRating, { color: rankColor(p.rating) }]}> {p.rating}</Text>
                ) : null}
              </View>
            ))}
          </View>
        </>
      ) : null}

      <SectionTitle>Notification channels</SectionTitle>
      {!settings ? (
        <Card>
          <Text style={s.warn}>
            Notification settings are unavailable for this profile.
          </Text>
          {notifyError ? <Text style={s.devMeta}>{notifyError}</Text> : null}
          <Text style={s.devMeta}>
            The server returns this when the id has tracker data but no row in
            the `users` table — switch profile below, or create the account.
          </Text>
        </Card>
      ) : (
      <Card>
        {CHANNELS.map((ch) => {
          const on = (settings.channels || []).includes(ch);
          const prov = providers && providers[ch];
          const configured = !prov || prov.configured !== false;
          return (
            <TouchableOpacity
              key={ch}
              style={s.chRow}
              activeOpacity={0.7}
              disabled={busy}
              onPress={() => toggleChannel(ch)}
            >
              <View style={[s.toggle, on && s.toggleOn]}>
                <View style={[s.knob, on && s.knobOn]} />
              </View>
              <View style={s.chMain}>
                <Text style={s.chName}>{ch}</Text>
                {!configured ? (
                  <Text style={s.chWarn}>not configured on the server</Text>
                ) : null}
              </View>
            </TouchableOpacity>
          );
        })}
      </Card>
      )}

      <SectionTitle note={transports.length ? transports.join(', ') : 'no transport'}>
        This device
      </SectionTitle>
      <Card>
        <TouchableOpacity
          style={[s.btn, busy && s.btnOff]}
          onPress={doRegister}
          disabled={busy}
          activeOpacity={0.8}
        >
          <Text style={s.btnText}>Register this device for push</Text>
        </TouchableOpacity>

        {pushState === PUSH_STATES.DENIED ? (
          <Text style={s.denied}>
            {pushMsg}{'\n'}Enable notifications for Praxis in your system settings, then try again.
          </Text>
        ) : pushState === PUSH_STATES.UNSUPPORTED ? (
          <Text style={s.warn}>{pushMsg}</Text>
        ) : pushState === PUSH_STATES.ERROR ? (
          <Text style={s.denied}>{pushMsg}</Text>
        ) : pushMsg ? (
          <Text style={s.ok}>{pushMsg}</Text>
        ) : null}

        <TouchableOpacity
          style={[s.btnGhost, busy && s.btnOff]}
          onPress={doTest}
          disabled={busy || !devices.length}
          activeOpacity={0.8}
        >
          <Text style={[s.btnGhostText, !devices.length && s.btnGhostOff]}>
            Send a test push
          </Text>
        </TouchableOpacity>
        {pushProvider && pushProvider.configured === false ? (
          <Text style={s.warn}>The server has no push transport configured.</Text>
        ) : null}
      </Card>

      <SectionTitle note={`${devices.length}`}>Registered devices</SectionTitle>
      {devices.length === 0 ? (
        <Empty>No devices registered yet.</Empty>
      ) : devices.map((d) => (
        <View key={d.id} style={s.devRow}>
          <View style={s.devMain}>
            <Text style={s.devLabel}>{d.label || 'Unnamed device'}</Text>
            <Text style={s.devMeta}>
              {d.provider} · {d.platform} · {d.token}
              {d.lastOkAt ? ` · last ok ${relPast(Date.now() - new Date(d.lastOkAt).getTime())}` : ''}
            </Text>
            {d.disabled ? <Text style={s.devErr}>disabled — {d.lastError || 'dead token'}</Text> : null}
          </View>
          <TouchableOpacity onPress={() => removeDevice(d)} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}>
            <Text style={s.devDel}>Remove</Text>
          </TouchableOpacity>
        </View>
      ))}

      <SectionTitle>Switch profile</SectionTitle>
      <View style={s.chips}>
        {users.map((u) => (
          <TouchableOpacity
            key={u.id}
            onPress={() => switchUser(u.id)}
            activeOpacity={0.7}
            style={[s.userChip, u.id === uid && s.userChipOn]}
          >
            <Text style={[s.userChipText, u.id === uid && s.userChipTextOn]}>
              {u.displayName || `User ${u.id}`}
            </Text>
            <Text style={s.userChipId}>#{u.id}</Text>
          </TouchableOpacity>
        ))}
      </View>

      <Text style={s.foot}>{API_BASE}</Text>
    </ScrollView>
  );
}

const s = StyleSheet.create({
  scroll: { padding: 18, paddingBottom: 48 },
  h1: { color: C.text, fontSize: 28, fontWeight: '800', letterSpacing: -0.5 },
  sub: { color: C.dim, fontSize: 13, marginTop: 3 },

  tiles: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 16 },
  tile: {
    flexGrow: 1, flexBasis: '46%', backgroundColor: C.surface, borderWidth: 1,
    borderColor: C.line, borderRadius: R.md, padding: 13,
  },
  tileVal: { color: C.accent, fontSize: 23, fontWeight: '800' },
  tileLabel: { color: C.dim, fontSize: 12, marginTop: 2 },

  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  platChip: {
    flexDirection: 'row', alignItems: 'center', backgroundColor: C.surface,
    borderWidth: 1, borderColor: C.line, borderRadius: 999,
    paddingVertical: 6, paddingHorizontal: 12,
  },
  dot: { width: 7, height: 7, borderRadius: 4, marginRight: 7 },
  platName: { color: C.text, fontSize: 12.5, fontWeight: '600' },
  platRating: { fontSize: 12.5, fontWeight: '700' },

  chRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 9 },
  toggle: {
    width: 40, height: 23, borderRadius: 999, backgroundColor: C.surface3,
    borderWidth: 1, borderColor: C.line2, padding: 2, justifyContent: 'center',
  },
  toggleOn: { backgroundColor: C.accentSoft, borderColor: C.accentLine },
  knob: { width: 17, height: 17, borderRadius: 999, backgroundColor: C.faint },
  knobOn: { backgroundColor: C.accent, alignSelf: 'flex-end' },
  chMain: { marginLeft: 12, flex: 1 },
  chName: { color: C.text, fontSize: 14, fontWeight: '600', textTransform: 'capitalize' },
  chWarn: { color: C.warn, fontSize: 11.5, marginTop: 2 },

  btn: {
    backgroundColor: C.accent, borderRadius: R.sm, paddingVertical: 12,
    alignItems: 'center',
  },
  btnOff: { opacity: 0.5 },
  btnText: { color: C.bg, fontWeight: '800', fontSize: 14 },
  btnGhost: {
    marginTop: 10, borderWidth: 1, borderColor: C.line2, borderRadius: R.sm,
    paddingVertical: 11, alignItems: 'center',
  },
  btnGhostText: { color: C.text, fontWeight: '700', fontSize: 13.5 },
  btnGhostOff: { color: C.faint },
  ok: { color: C.good, fontSize: 12.5, marginTop: 10, lineHeight: 17 },
  warn: { color: C.warn, fontSize: 12.5, marginTop: 10, lineHeight: 17 },
  denied: { color: C.crit, fontSize: 12.5, marginTop: 10, lineHeight: 17 },

  devRow: {
    flexDirection: 'row', alignItems: 'center', backgroundColor: C.surface,
    borderWidth: 1, borderColor: C.line, borderRadius: R.md, padding: 12,
    marginBottom: 8,
  },
  devMain: { flex: 1, paddingRight: 10 },
  devLabel: { color: C.text, fontSize: 13.5, fontWeight: '600' },
  devMeta: { color: C.faint, fontSize: 11, marginTop: 3 },
  devErr: { color: C.crit, fontSize: 11, marginTop: 3 },
  devDel: { color: C.crit, fontSize: 12.5, fontWeight: '700' },

  userChip: {
    flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: C.surface,
    borderWidth: 1, borderColor: C.line, borderRadius: 999,
    paddingVertical: 8, paddingHorizontal: 13,
  },
  userChipOn: { backgroundColor: C.accentSoft, borderColor: C.accentLine },
  userChipText: { color: C.dim, fontSize: 13, fontWeight: '600' },
  userChipTextOn: { color: C.accent },
  userChipId: { color: C.faint, fontSize: 11 },

  foot: { color: C.faint, fontSize: 11, marginTop: 28, textAlign: 'center' },
});
