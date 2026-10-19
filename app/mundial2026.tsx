import {
  StyleSheet,
  View,
} from 'react-native';

import {
  useRouter,
} from 'expo-router';

import Screen
from '../components/ui/Screen';

import Header
from '../components/ui/Header';

export default function Mundial2026Screen() {

  const router =
    useRouter();

  return (

    <Screen>

      <Header
        title="Mundial 2026"
        onBack={() =>
          router.back()
        }
      />

      <View
        style={styles.container}
      >

        <iframe
          src="https://www.scorebat.com/embed/league/fifa-world-cup/?token=MzMyNjk5XzE3ODI0Mzc1MDdfMTQ2ZWM5MzRjYjQ1N2Y5ZDdlZDVmNTBiYTNiMmQ5N2I1N2IwNTVlNA==&pref=%7B%22nomaxwidth%22%3Atrue%2C%22language%22%3A%22es%22%7D"
          allowFullScreen
          style={{
            width: '100%',
            height: '100%',
            border: 'none',
            backgroundColor: '#fff',
          }}
        />

      </View>

    </Screen>

  );

}

const styles =
  StyleSheet.create({

    container: {

      flex: 1,

    },

  });