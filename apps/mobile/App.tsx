import { SafeAreaView, StyleSheet } from 'react-native';
import PairingScreen from './src/screens/PairingScreen';

export default function App() {
  return (
    <SafeAreaView style={styles.root}>
      <PairingScreen />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#0F1115' },
});
