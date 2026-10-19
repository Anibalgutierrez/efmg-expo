import {
  memo,
} from 'react';

import {
  View,
} from 'react-native';

import AppText
  from '@/components/ui/AppText';

import useTheme
  from '@/hooks/useTheme';

import {
  Player,
} from '../types/player.types';

import {
  RADIUS,
} from '@/theme/radius';

import {
  SPACING,
} from '@/theme/spacing';

type Props = {
  players: Player[];
  formation: string;
};

function FieldView({
  players,
  formation,
}: Props) {

  const {
    COLORS,
  } = useTheme();

  const goalkeeper =
    players.find(
      player =>
        player.mainPosition === 'ARQ',
    );

  const defenders =
    players.filter(
      player =>
        player.mainPosition === 'DEF',
    );

  const midfielders =
    players.filter(
      player =>
        player.mainPosition === 'VOL',
    );

  const forwards =
    players.filter(
      player =>
        player.mainPosition === 'DEL',
    );

  return (

    <View
      style={{

        backgroundColor:
          '#2E7D32',

        borderRadius:
          RADIUS.lg,

        padding:
          SPACING.lg,

        marginTop:
          SPACING.lg,

        gap:
          SPACING.lg,

      }}
    >

      <AppText
        style={{
          color: 'white',
          textAlign: 'center',
          fontWeight: '700',
        }}
      >
        Esquema {formation}
      </AppText>

      {/* DELANTEROS */}

      <View
        style={{
          alignItems: 'center',
        }}
      >

        {forwards.map(player => (

          <AppText
            key={player.id}
            style={{
              color: 'white',
            }}
          >
            ⚽ {player.firstName}
          </AppText>

        ))}

      </View>

      {/* VOLANTES */}

      <View
        style={{
          alignItems: 'center',
        }}
      >

        {midfielders.map(player => (

          <AppText
            key={player.id}
            style={{
              color: 'white',
            }}
          >
            🔵 {player.firstName}
          </AppText>

        ))}

      </View>

      {/* DEFENSORES */}

      <View
        style={{

          flexDirection:
            'row',

          justifyContent:
            'space-evenly',

        }}
      >

        {defenders.map(player => (

          <AppText
            key={player.id}
            style={{
              color: 'white',
            }}
          >
            🟡 {player.firstName}
          </AppText>

        ))}

      </View>

      {/* ARQUERO */}

      <View
        style={{
          alignItems: 'center',
        }}
      >

        {goalkeeper && (

          <AppText
            style={{
              color: 'white',
            }}
          >
            🥅 {goalkeeper.firstName}
          </AppText>

        )}

      </View>

    </View>

  );

}

export default memo(
  FieldView,
);