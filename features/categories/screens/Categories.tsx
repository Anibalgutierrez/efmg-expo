import {
  useCallback,
} from 'react';

import {
  View,
} from 'react-native';

import {
  FlashList,
  ListRenderItem,
} from '@shopify/flash-list';

import {
  useRouter,
} from 'expo-router';

import Screen
  from '@/components/ui/Screen';

import Header
  from '@/components/ui/Header';

import CategoryCard
  from '../components/CategoryCard';

import {
  categories,
} from '../data';

import {
  getPlayersCount,
} from '../utils/players.utils';

import {
  Category,
} from '../types/category.types';

export default function Categories() {

  const router =
    useRouter();

  // =========================
  // RENDER ITEM
  // =========================

  const renderItem:
    ListRenderItem<Category> =

    useCallback(

      ({ item }) => (

        <CategoryCard

          category={item}

          playersCount={
            getPlayersCount(item.id)
          }

          onPress={() =>
            router.push(
              `/categorias/${item.id}`,
            )
          }

        />

      ),

      [router],

    );

  return (

    <Screen>

      <View
        style={{
          flex: 1,
        }}
      >

        <FlashList

          data={categories}

          renderItem={
            renderItem
          }

          keyExtractor={(item) =>
            item.id
          }

          showsVerticalScrollIndicator={
            false
          }

          contentContainerStyle={{
            padding: 16,
            paddingBottom: 120,
          }}

        />

      </View>

    </Screen>

  );

}