// The hub for every screen that is rendered by the embedded web app.
//
// These five areas share one property: they are content-heavy and already
// solved on the web. The article renderer with its server-compiled TikZ
// figures, the code editor and judge, the test engine — reimplementing any of
// them natively would mean two implementations to keep in step. So this screen
// is a native index, and everything it opens is the real web app.
import React from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';

import { C, R } from '../theme';

const AREAS = [
  {
    route: '/learn',
    title: 'Learn',
    blurb: 'Tracks, lessons and articles — with diagrams and language tabs.',
    tint: C.accent,
  },
  {
    route: '/code',
    title: 'Code Lab',
    blurb: 'The editor and judge, exactly as on the web.',
    tint: C.violet,
  },
  {
    route: '/practice',
    title: 'Practice',
    blurb: 'The test engine — timed question sets.',
    tint: C.cyan,
  },
  {
    route: '/interview',
    title: 'Interview mode',
    blurb: 'Mock interview drills.',
    tint: C.warn,
  },
  {
    route: '/contests/analysis',
    title: 'Contest analysis',
    blurb: 'What actually happened in your last rounds.',
    tint: C.good,
  },
  {
    route: '/cyber',
    title: 'Cyber Range',
    blurb: 'Hands-on security labs.',
    tint: C.crit,
  },
];

export default function LibraryScreen({ navigation }) {
  return (
    <ScrollView contentContainerStyle={s.scroll}>
      <Text style={s.h1}>Library</Text>
      <Text style={s.sub}>Everything long-form, rendered by the web app.</Text>

      {AREAS.map((a) => (
        <TouchableOpacity
          key={a.route}
          activeOpacity={0.75}
          style={s.card}
          onPress={() => navigation.navigate('Web', { route: a.route, title: a.title })}
        >
          <View style={[s.edge, { backgroundColor: a.tint }]} />
          <View style={s.cardMain}>
            <Text style={s.cardTitle}>{a.title}</Text>
            <Text style={s.cardBlurb}>{a.blurb}</Text>
          </View>
          <Text style={[s.chev, { color: a.tint }]}>›</Text>
        </TouchableOpacity>
      ))}
    </ScrollView>
  );
}

const s = StyleSheet.create({
  scroll: { padding: 18, paddingBottom: 48 },
  h1: { color: C.text, fontSize: 28, fontWeight: '800', letterSpacing: -0.5 },
  sub: { color: C.dim, fontSize: 13, marginTop: 3, marginBottom: 18 },
  card: {
    flexDirection: 'row', alignItems: 'center', backgroundColor: C.surface,
    borderWidth: 1, borderColor: C.line, borderRadius: R.md,
    padding: 15, paddingLeft: 18, marginBottom: 10, overflow: 'hidden',
  },
  edge: { position: 'absolute', left: 0, top: 0, bottom: 0, width: 3 },
  cardMain: { flex: 1, paddingRight: 10 },
  cardTitle: { color: C.text, fontSize: 16, fontWeight: '700' },
  cardBlurb: { color: C.faint, fontSize: 12.5, marginTop: 4, lineHeight: 17 },
  chev: { fontSize: 26, fontWeight: '300' },
});
