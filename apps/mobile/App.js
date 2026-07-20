// Praxis mobile — a hybrid shell.
//
// Native where native earns it: Today (works offline, ticks queue and sync),
// Contests (glanceable, and where a push reminder lands), Profile (device
// registration). Embedded web app everywhere else, so the article renderer,
// judge and test engine are never reimplemented and cannot drift.
import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { NavigationContainer } from '@react-navigation/native';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { flushOutbox } from './src/api';
import EmbedWebView from './src/components/EmbedWebView';
import { loadUserId } from './src/session';
import {
  addNotificationTapListener, getInitialNotification, targetForNotification,
} from './src/push';
import ContestsScreen from './src/screens/ContestsScreen';
import LibraryScreen from './src/screens/LibraryScreen';
import ProfileScreen from './src/screens/ProfileScreen';
import TodayScreen from './src/screens/TodayScreen';
import { C } from './src/theme';

const Tab = createBottomTabNavigator();
const Stack = createNativeStackNavigator();

// Text glyphs rather than an icon font: Expo Go has no vector-icon set bundled
// by default, and a missing glyph is worse than a plain one.
const ICONS = { Today: '◉', Learn: '▤', Contests: '◷', Profile: '☰' };

const navTheme = {
  dark: true,
  colors: {
    primary: C.accent,
    background: C.bg,
    card: C.surface,
    text: C.text,
    border: C.line,
    notification: C.accent,
  },
};

const screenHeader = {
  headerStyle: { backgroundColor: C.bg },
  headerTitleStyle: { color: C.text, fontSize: 16, fontWeight: '700' },
  headerTintColor: C.accent,
  headerShadowVisible: false,
  contentStyle: { backgroundColor: C.bg },
};

/** Shared by every tab that can push an embedded web view. */
function WebScreen({ route }) {
  const { route: target } = route.params || {};
  return <EmbedWebView route={target || '/dashboard'} />;
}

function LearnStack() {
  return (
    <Stack.Navigator screenOptions={screenHeader}>
      <Stack.Screen name="Library" component={LibraryScreen} options={{ headerShown: false }} />
      <Stack.Screen
        name="Web"
        component={WebScreen}
        options={({ route }) => ({ title: (route.params && route.params.title) || 'Praxis' })}
      />
    </Stack.Navigator>
  );
}

function Tabs() {
  return (
    <Tab.Navigator
      screenOptions={({ route }) => ({
        headerShown: false,
        tabBarActiveTintColor: C.accent,
        tabBarInactiveTintColor: C.faint,
        tabBarStyle: {
          backgroundColor: C.surface,
          borderTopColor: C.line,
          // Room for the gesture bar; without it the labels sit under it.
          height: 62,
          paddingTop: 6,
          paddingBottom: 8,
        },
        tabBarLabelStyle: { fontSize: 11, fontWeight: '600' },
        tabBarIcon: ({ color }) => (
          <Text style={{ color, fontSize: 17 }}>{ICONS[route.name] || '•'}</Text>
        ),
      })}
    >
      <Tab.Screen name="Today" component={TodayScreen} />
      <Tab.Screen name="Learn" component={LearnStack} />
      <Tab.Screen name="Contests" component={ContestsScreen} />
      <Tab.Screen name="Profile" component={ProfileScreen} />
    </Tab.Navigator>
  );
}

export default function App() {
  const navRef = useRef(null);
  const [ready, setReady] = useState(false);

  // The persisted profile must be known before the first request goes out, or
  // that request lands on the wrong user and caches under the wrong key.
  useEffect(() => {
    let alive = true;
    loadUserId().then(() => alive && setReady(true));
    return () => { alive = false; };
  }, []);

  // Anything queued while offline gets one attempt at startup; the Today screen
  // handles the reconnect case while running.
  useEffect(() => {
    if (ready) flushOutbox().catch(() => {});
  }, [ready]);

  // Notification taps, both while running and from a cold start.
  useEffect(() => {
    if (!ready) return undefined;
    const go = (response) => {
      const { tab } = targetForNotification(response);
      if (navRef.current && tab) navRef.current.navigate(tab);
    };
    getInitialNotification().then((r) => r && go(r));
    return addNotificationTapListener(go);
  }, [ready]);

  if (!ready) {
    return (
      <View style={s.boot}>
        <StatusBar style="light" />
        <ActivityIndicator color={C.accent} size="large" />
      </View>
    );
  }

  return (
    <SafeAreaProvider>
      <StatusBar style="light" />
      <NavigationContainer ref={navRef} theme={navTheme}>
        <Tabs />
      </NavigationContainer>
    </SafeAreaProvider>
  );
}

const s = StyleSheet.create({
  boot: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: C.bg },
});
