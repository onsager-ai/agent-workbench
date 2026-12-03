import { BlurView } from 'expo-blur';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useColorScheme,
  View,
} from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';

import { clearSession, readAccessConfig, restoreSession, signIn, type Session } from './access';

const config = readAccessConfig();

const light = {
  background: '#efeff2',
  halo: '#e1e1e8',
  surface: '#f9f9fb',
  text: '#16161a',
  secondary: '#4e505b',
  border: '#c8c9d1',
};
const dark = {
  background: '#17171c',
  halo: '#26262f',
  surface: '#2c2c35',
  text: '#f5f5f8',
  secondary: '#c2c3ce',
  border: '#575863',
};

function SignIn() {
  const isDark = useColorScheme() === 'dark';
  const colors = isDark ? dark : light;
  const [session, setSession] = useState<Session | null>(null);
  const [busy, setBusy] = useState(Boolean(config));
  const [message, setMessage] = useState('');

  useEffect(() => {
    if (!config) return;
    let active = true;
    restoreSession(config)
      .then((restored) => { if (active) setSession(restored); })
      .catch(() => { if (active) setMessage('Could not restore your session. Sign in to try again.'); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, []);

  async function handlePress() {
    if (!config || busy) return;
    setBusy(true);
    setMessage('');
    try {
      if (session) {
        await clearSession();
        setSession(null);
      } else {
        setSession(await signIn(config));
      }
    } catch {
      setMessage(session ? 'Could not remove the saved session. Try again.' : 'Could not sign in. Try again.');
    } finally {
      setBusy(false);
    }
  }

  const title = session ? 'Signed in' : 'Welcome';
  const description = !config
    ? 'This build needs staging sign-in settings.'
    : session
      ? 'Your staging session is ready.'
      : 'Sign in to connect to your workspace.';

  return (
    <SafeAreaView style={[styles.safeArea, { backgroundColor: colors.background }]}>
      <StatusBar style={isDark ? 'light' : 'dark'} />
      <View
        accessible={false}
        importantForAccessibility="no-hide-descendants"
        pointerEvents="none"
        style={[styles.halo, { backgroundColor: colors.halo }]}
      />
      <ScrollView contentContainerStyle={styles.scroll}>
        <View style={styles.content}>
          <Text accessibilityRole="header" style={[styles.title, { color: colors.text }]}>{title}</Text>
          <Text style={[styles.description, { color: colors.secondary }]}>{description}</Text>
          {config && (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ busy, disabled: busy }}
              disabled={busy}
              onPress={handlePress}
              style={({ pressed }) => [
                styles.control,
                {
                  borderColor: colors.border,
                  backgroundColor: Platform.OS === 'ios' ? 'transparent' : colors.surface,
                  opacity: pressed ? 0.75 : 1,
                },
              ]}
            >
              {Platform.OS === 'ios' && (
                <BlurView
                  pointerEvents="none"
                  tint={isDark ? 'systemThinMaterialDark' : 'systemThinMaterialLight'}
                  intensity={55}
                  style={StyleSheet.absoluteFill}
                />
              )}
              {busy && <ActivityIndicator color={colors.secondary} />}
              <Text style={[styles.controlLabel, { color: colors.text }]}>
                {session ? 'Sign out' : 'Sign in'}
              </Text>
            </Pressable>
          )}
          {Boolean(message) && (
            <Text accessibilityRole="alert" style={[styles.message, { color: colors.secondary }]}>
              {message}
            </Text>
          )}
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <SignIn />
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1, overflow: 'hidden' },
  halo: { position: 'absolute', width: 420, height: 420, borderRadius: 210, top: '44%', right: '-35%' },
  scroll: { flexGrow: 1, justifyContent: 'center', paddingHorizontal: 24, paddingVertical: 36 },
  content: { width: '100%', maxWidth: 420, alignSelf: 'center', gap: 12 },
  title: { fontSize: 36, fontWeight: '700', letterSpacing: -1.1 },
  description: { fontSize: 17, lineHeight: 25 },
  control: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    gap: 10,
    marginTop: 12,
    minHeight: 52,
    paddingHorizontal: 20,
    paddingVertical: 12,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 26,
    overflow: 'hidden',
  },
  controlLabel: { flexShrink: 1, fontSize: 17, fontWeight: '600', textAlign: 'center' },
  message: { fontSize: 15, lineHeight: 22 },
});
