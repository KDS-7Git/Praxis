// Today — the daily plan as a checklist.
//
// This is the one content screen built natively rather than embedded, because
// it is the screen opened on a commute: it has to render from disk with no
// signal, and a tick made underground has to survive until there is one. The
// embedded web app can do neither — apps/web fetches over the network on every
// view and has no service worker, so offline it renders nothing at all.
//
// The analytical depth of the plan (platform mix, decay rationale, drill
// preview, coverage breakdown) is NOT duplicated here; "Open the full plan"
// hands off to the real thing rather than growing a second implementation.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Linking, RefreshControl, ScrollView, StyleSheet, Text, TouchableOpacity, View,
} from 'react-native';

import { flushOutbox, getPlan, setPlanProgress } from '../api';
import { outboxCount } from '../storage';
import { C, platTint, R } from '../theme';
import {
  Card, Empty, ErrorState, Loading, SectionTitle, StaleBanner, useNetwork,
} from '../components/ui';

// The three plan collections have different shapes — `solve` items carry
// `name`, `read` items carry `title` — so they are normalised to one row shape
// here rather than special-cased at every render site.
function toRows(plan) {
  const solve = (plan.solve || []).map((it) => ({
    key: it.key,
    title: it.name,
    sub: [it.platform, it.difficulty || (it.rating != null ? `rated ${it.rating}` : null)]
      .filter(Boolean).join(' · '),
    url: it.url,
    done: it.done,
    autoDone: it.autoDone,
    tint: platTint(it.platform),
  }));
  const revise = (plan.revise || []).map((it) => ({
    key: it.key,
    title: it.name || it.itemId,
    sub: it.why || it.reason,
    url: it.url,
    done: it.done,
    autoDone: it.autoDone,
    tint: platTint(it.platform),
  }));
  const read = (plan.read || []).map((it) => ({
    key: it.key,
    title: it.title,
    sub: [it.topic, it.kind].filter(Boolean).join(' · '),
    // `isText` items live in the app's own reader, not on the open web.
    url: it.isText ? null : it.url,
    done: it.done,
    autoDone: it.autoDone,
    tint: C.violet,
  }));
  return { solve, revise, read };
}

function Row({ item, onToggle, busy }) {
  const openable = !!item.url;
  return (
    <View style={[s.row, item.done && s.rowDone]}>
      <TouchableOpacity
        onPress={() => !item.autoDone && onToggle(item)}
        disabled={item.autoDone || busy}
        hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
        style={[
          s.check,
          item.done && s.checkOn,
          item.autoDone && s.checkAuto,
        ]}
        activeOpacity={0.7}
      >
        <Text style={[s.checkMark, item.done && s.checkMarkOn]}>
          {item.done ? '✓' : ''}
        </Text>
      </TouchableOpacity>

      <TouchableOpacity
        style={s.rowMain}
        activeOpacity={openable ? 0.6 : 1}
        onPress={() => openable && Linking.openURL(item.url).catch(() => {})}
      >
        <Text style={[s.rowTitle, item.done && s.rowTitleDone]} numberOfLines={2}>
          {item.title}
        </Text>
        {item.sub ? <Text style={s.rowSub} numberOfLines={2}>{item.sub}</Text> : null}
        {item.autoDone ? (
          // The server saw an accepted submission for this. Presenting it as a
          // togglable checkbox would invite the user to "correct" a fact.
          <Text style={s.auto}>already solved today</Text>
        ) : null}
      </TouchableOpacity>

      <View style={[s.tint, { backgroundColor: item.tint }]} />
    </View>
  );
}

export default function TodayScreen({ navigation }) {
  const online = useNetwork();
  const [plan, setPlan] = useState(null);
  const [stale, setStale] = useState(false);
  const [cachedAt, setCachedAt] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [queued, setQueued] = useState(0);
  const [busyKeys, setBusyKeys] = useState({});
  // Ticks made since the last fetch, layered over the server's view so the
  // checkbox responds immediately instead of after a round trip.
  const [localTicks, setLocalTicks] = useState({});

  const load = useCallback(async (isRefresh) => {
    if (isRefresh) setRefreshing(true); else setLoading(true);
    setError(null);
    try {
      const { data, stale: st, cachedAt: at } = await getPlan();
      setPlan(data);
      setStale(st);
      setCachedAt(at);
      if (!st) setLocalTicks({});
    } catch (e) {
      setError(e);
    } finally {
      setLoading(false);
      setRefreshing(false);
      setQueued(await outboxCount());
    }
  }, []);

  useEffect(() => { load(false); }, [load]);

  // Coming back online is the moment queued ticks should land — and the moment
  // the plan is worth refetching, since the server may now disagree with the
  // optimistic state on screen.
  useEffect(() => {
    if (online !== true) return;
    let cancelled = false;
    (async () => {
      const before = await outboxCount();
      if (!before) return;
      const res = await flushOutbox();
      if (cancelled) return;
      setQueued(res.remaining);
      if (res.sent > 0) load(true);
    })();
    return () => { cancelled = true; };
  }, [online, load]);

  const rows = useMemo(() => (plan ? toRows(plan) : { solve: [], revise: [], read: [] }), [plan]);

  const withLocal = useCallback(
    (list) => list.map((r) => (r.key in localTicks ? { ...r, done: localTicks[r.key] } : r)),
    [localTicks],
  );

  const onToggle = useCallback(async (item) => {
    const next = !(item.key in localTicks ? localTicks[item.key] : item.done);
    setLocalTicks((m) => ({ ...m, [item.key]: next }));
    setBusyKeys((m) => ({ ...m, [item.key]: true }));
    try {
      const { queued: wasQueued } = await setPlanProgress(plan.date, item.key, next);
      if (wasQueued) setQueued(await outboxCount());
    } catch (e) {
      // The server refused it — roll the checkbox back rather than leaving the
      // screen claiming something the server does not agree with.
      setLocalTicks((m) => {
        const { [item.key]: _drop, ...rest } = m;
        return rest;
      });
    } finally {
      setBusyKeys((m) => {
        const { [item.key]: _drop, ...rest } = m;
        return rest;
      });
    }
  }, [localTicks, plan]);

  if (loading) return <Loading label="Loading today's plan…" />;
  if (error) return <ErrorState error={error} onRetry={() => load(false)} />;
  if (!plan) return <ErrorState error="No plan returned" onRetry={() => load(false)} />;

  const all = [...rows.solve, ...rows.revise, ...rows.read];
  const localDone = withLocal(all).filter((r) => r.done).length;
  const total = all.length;
  const pct = total ? Math.round((localDone / total) * 100) : 0;

  return (
    <ScrollView
      contentContainerStyle={s.scroll}
      refreshControl={
        <RefreshControl refreshing={refreshing} onRefresh={() => load(true)} tintColor={C.accent} />
      }
    >
      {stale ? <StaleBanner cachedAt={cachedAt} queued={queued} /> : null}
      {!stale && queued > 0 ? <StaleBanner cachedAt={null} queued={queued} /> : null}

      <Text style={s.h1}>Today</Text>
      <Text style={s.date}>
        {plan.date}{plan.isToday ? '' : ' · not today'}
        {plan.streak ? ` · ${plan.streak}-day streak` : ''}
      </Text>

      <Card style={s.progressCard}>
        <View style={s.progressTop}>
          <Text style={s.progressCount}>
            <Text style={s.progressBig}>{localDone}</Text>
            <Text style={s.progressOf}> / {total} done</Text>
          </Text>
          <Text style={s.progressPct}>{pct}%</Text>
        </View>
        <View style={s.bar}>
          <View style={[s.barFill, { width: `${pct}%` }]} />
        </View>
      </Card>

      {plan.focus ? (
        <Card style={s.focus}>
          <Text style={s.focusLabel}>FOCUS</Text>
          <Text style={s.focusTitle}>{plan.focus.label}</Text>
          {plan.focus.why ? <Text style={s.focusWhy}>{plan.focus.why}</Text> : null}
        </Card>
      ) : null}

      <SectionTitle note={`${rows.solve.length}`}>Solve</SectionTitle>
      {rows.solve.length
        ? withLocal(rows.solve).map((it) => (
          <Row key={it.key} item={it} onToggle={onToggle} busy={!!busyKeys[it.key]} />
        ))
        : <Empty>Nothing queued to solve today.</Empty>}

      <SectionTitle note={`${rows.revise.length}`}>Revise</SectionTitle>
      {(plan.reviseReasons || []).map((r, i) => (
        <Text key={i} style={s.reason}>{r}</Text>
      ))}
      {rows.revise.length
        ? withLocal(rows.revise).map((it) => (
          <Row key={it.key} item={it} onToggle={onToggle} busy={!!busyKeys[it.key]} />
        ))
        : <Empty>Nothing due for revision.</Empty>}

      <SectionTitle note={`${rows.read.length}`}>Read</SectionTitle>
      {rows.read.length
        ? withLocal(rows.read).map((it) => (
          <Row key={it.key} item={it} onToggle={onToggle} busy={!!busyKeys[it.key]} />
        ))
        : <Empty>Nothing to read today.</Empty>}

      <TouchableOpacity
        style={s.deep}
        activeOpacity={0.7}
        onPress={() => navigation.navigate('Learn', { screen: 'Web', params: { route: `/plan/${plan.date}`, title: 'Full plan' } })}
      >
        <Text style={s.deepText}>Open the full plan</Text>
        <Text style={s.deepHint}>
          platform mix, decay signals and the drill — rendered by the web app
        </Text>
      </TouchableOpacity>
    </ScrollView>
  );
}

const s = StyleSheet.create({
  scroll: { padding: 18, paddingBottom: 48 },
  h1: { color: C.text, fontSize: 28, fontWeight: '800', letterSpacing: -0.5 },
  date: { color: C.dim, fontSize: 13, marginTop: 3 },

  progressCard: { marginTop: 18 },
  progressTop: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between' },
  progressCount: { color: C.dim },
  progressBig: { color: C.text, fontSize: 24, fontWeight: '800' },
  progressOf: { color: C.dim, fontSize: 14 },
  progressPct: { color: C.accent, fontSize: 15, fontWeight: '700' },
  bar: {
    height: 6, borderRadius: 3, backgroundColor: C.surface3,
    marginTop: 12, overflow: 'hidden',
  },
  barFill: { height: 6, borderRadius: 3, backgroundColor: C.accent },

  focus: {
    marginTop: 14, borderColor: C.accentLine, backgroundColor: C.accentSoft,
  },
  focusLabel: {
    color: C.accent, fontSize: 10, fontWeight: '800', letterSpacing: 1.4,
  },
  focusTitle: { color: C.text, fontSize: 17, fontWeight: '700', marginTop: 5 },
  focusWhy: { color: C.dim, fontSize: 12.5, marginTop: 5, lineHeight: 17 },

  reason: { color: C.faint, fontSize: 12, fontStyle: 'italic', marginBottom: 8, lineHeight: 16 },

  row: {
    flexDirection: 'row', alignItems: 'flex-start',
    backgroundColor: C.surface, borderWidth: 1, borderColor: C.line,
    borderRadius: R.md, padding: 12, marginBottom: 8, overflow: 'hidden',
  },
  rowDone: { opacity: 0.55 },
  check: {
    width: 24, height: 24, borderRadius: 7, borderWidth: 1.5,
    borderColor: C.line2, alignItems: 'center', justifyContent: 'center',
    marginRight: 11, marginTop: 1,
  },
  checkOn: { backgroundColor: C.accent, borderColor: C.accent },
  checkAuto: { borderStyle: 'dashed' },
  checkMark: { color: 'transparent', fontSize: 14, fontWeight: '900', lineHeight: 17 },
  checkMarkOn: { color: C.bg },
  rowMain: { flex: 1, paddingRight: 6 },
  rowTitle: { color: C.text, fontSize: 14.5, fontWeight: '600', lineHeight: 19 },
  rowTitleDone: { textDecorationLine: 'line-through', color: C.dim },
  rowSub: { color: C.faint, fontSize: 12, marginTop: 3, lineHeight: 16 },
  auto: { color: C.good, fontSize: 11, marginTop: 4, fontWeight: '600' },
  // A thin platform-coloured edge, the native echo of the web app's row accent.
  tint: { position: 'absolute', left: 0, top: 0, bottom: 0, width: 3 },

  deep: {
    marginTop: 26, borderWidth: 1, borderColor: C.line, borderStyle: 'dashed',
    borderRadius: R.md, padding: 14, alignItems: 'center',
  },
  deepText: { color: C.accent, fontSize: 14, fontWeight: '700' },
  deepHint: { color: C.faint, fontSize: 11.5, marginTop: 4, textAlign: 'center' },
});
