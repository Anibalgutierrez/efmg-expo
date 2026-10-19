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

import {
  TYPOGRAPHY,
} from '@/theme/typography';

type Props = {
  player: Player;
};

function PlayerRow({
  player,
}: Props) {

  const {
    COLORS,
  } = useTheme();

  return (

    <View
      style={{

        flexDirection:
          'row',

        alignItems:
          'center',

        backgroundColor:
          COLORS.surface,

        borderRadius:
          RADIUS.md,

        paddingHorizontal:
          SPACING.md,

        paddingVertical:
          SPACING.sm,

        marginBottom:
          SPACING.sm,

      }}
    >

      <AppText
        style={{

          width: 34,

          color:
            COLORS.primary,

          fontSize:
            TYPOGRAPHY.body,

          fontWeight:
            '700',

        }}
      >
        {player.number ?? '-'}
      </AppText>

      <AppText
        style={{

          flex: 1,

          color:
            COLORS.text,

          fontSize:
            TYPOGRAPHY.body,

          fontWeight:
            '600',

        }}
      >
        {player.firstName} {player.lastName}
      </AppText>

      <AppText
        style={{

          color:
            COLORS.textSecondary,

          fontSize:
            TYPOGRAPHY.caption,

          fontWeight:
            '700',

        }}
      >
        {player.mainPosition}
      </AppText>

    </View>

  );

}

export default memo(
  PlayerRow,
);