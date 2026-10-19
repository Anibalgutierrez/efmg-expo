import {
  memo,
} from 'react';

import {
  Pressable,
  View,
} from 'react-native';

import AppText
  from '@/components/ui/AppText';

import useTheme
  from '@/hooks/useTheme';

import {
  Category,
} from '../types/category.types';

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
  category: Category;
  playersCount: number;
  onPress: () => void;
};

function CategoryCard({
  category,
  playersCount,
  onPress,
}: Props) {

  const {
    COLORS,
  } = useTheme();

  return (

    <Pressable

      onPress={onPress}

      style={{

        backgroundColor:
          COLORS.surface,

        borderRadius:
          RADIUS.lg,

        padding:
          SPACING.md,

        marginBottom:
          SPACING.md,
      }}
    >

      <AppText
        style={{

          color:
            COLORS.primary,

          fontSize:
            TYPOGRAPHY.subtitle,

          fontWeight:
            '800',

          marginBottom:
            SPACING.md,
        }}
      >
        {category.name}
      </AppText>

      <View
        style={{
          gap: SPACING.xs,
        }}
      >

        <AppText
          style={{

            color:
              COLORS.text,

            fontSize:
              TYPOGRAPHY.body,
          }}
        >
          ⚽ {playersCount} jugadores en lista
        </AppText>

        <AppText
          style={{

            color:
              COLORS.text,

            fontSize:
              TYPOGRAPHY.body,
          }}
        >
         Formación: {category.formation}
        </AppText>

      </View>

    </Pressable>
  );
}

export default memo(
  CategoryCard,
);