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
  Category,
} from '../types/category.types';

import {
  SPACING,
} from '@/theme/spacing';

import {
  TYPOGRAPHY,
} from '@/theme/typography';

type Props = {
  category: Category;
  playersCount: number;
};

function CategoryHeader({
  category,
  playersCount,
}: Props) {

  const {
    COLORS,
  } = useTheme();

  return (

    <View
      style={{
        marginBottom: SPACING.lg,
      }}
    >

      <AppText
        style={{
          color: COLORS.primary,
          fontSize: TYPOGRAPHY.title,
          fontWeight: '800',
          marginBottom: SPACING.md,
        }}
      >
        {category.name}
      </AppText>

      <AppText
        style={{
          color: COLORS.text,
          fontSize: TYPOGRAPHY.body,
        }}
      >
        👤 Entrenador: {category.coach}
      </AppText>

      <AppText
        style={{
          color: COLORS.text,
          fontSize: TYPOGRAPHY.body,
        }}
      >
        ⚽ {playersCount} jugadores
      </AppText>

      <AppText
        style={{
          color: COLORS.text,
          fontSize: TYPOGRAPHY.body,
        }}
      >
        📐 Formación: {category.formation}
      </AppText>

    </View>

  );

}

export default memo(
  CategoryHeader,
);