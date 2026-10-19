import {
  memo,
} from 'react';

import {
  Pressable,
  Image,
  StyleSheet,
} from 'react-native';

import {
  useRouter,
} from 'expo-router';

function BotonProyecto() {

  const router =
    useRouter();

  return (

    <Pressable

      onPress={() =>
        router.push('/Escuela/predio')
      }

      hitSlop={12}

      style={({ pressed }) => [

        styles.button,

        {
          opacity:
            pressed
              ? 0.75
              : 1,
        },

      ]}

    >

      <Image

        source={
          require('../../../assets/logos/bandera.svg')
        }

        resizeMode="contain"

        style={styles.icon}

      />

    </Pressable>

  );

}

export default memo(BotonProyecto);

const styles =
  StyleSheet.create({

    button: {

      width: 40,

      height: 40,

      justifyContent:
        'center',

      alignItems:
        'center',

    },

    icon: {

      width: 30,

      height: 30,

    },

  });