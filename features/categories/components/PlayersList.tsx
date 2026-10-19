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

import PlayerRow
  from './PlayerRow';

import {
  Player,
} from '../types/player.types';

import {
  SPACING,
} from '@/theme/spacing';

import {
  TYPOGRAPHY,
} from '@/theme/typography';

type Props = {
  players: Player[];
};

function PlayersList({
  players,
}: Props) {

  const {
    COLORS,
  } = useTheme();

  return (

    <View>

      <AppText
        style={{
          color: COLORS.primary,
          fontSize: TYPOGRAPHY.title,
          fontWeight: '700',
          marginBottom: SPACING.md,
        }}
      >
        Plantel
      </AppText>

      {players.map((player) => (

        <PlayerRow

          key={player.id}

          player={player}

        />

      ))}

    </View>

  );

}

export default memo(
  PlayersList,
);