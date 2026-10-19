import {
  View, ScrollView,
} from 'react-native';

import {
  router,
  useLocalSearchParams,
} from 'expo-router';

import Screen
  from '@/components/ui/Screen';

import Header
  from '@/components/ui/Header';

import EmptyState
  from '@/components/ui/EmptyState';

import CategoryHeader
  from '../components/CategoryHeader';

import PlayersList
  from '../components/PlayersList';

import {
  getCategoryById,
} from '../utils/category.utils';

import {
  getPlayersByCategory,
} from '../utils/players.utils';

import FieldView
  from '../components/FieldView';

export default function Category() {

  const {
    id,
  } = useLocalSearchParams<{
    id: string;
  }>();

  const category =
    getCategoryById(
      id,
    );

  if (!category) {

    return (

      <Screen>

        <Header />

        <EmptyState
          title="Categoría no encontrada"
        />

      </Screen>

    );

  }

  const players =
    getPlayersByCategory(
      category.id,
    );

  return (

    <Screen>

      <Header
      
                title="Categoria"
      
                onBack={() => {
      
                  if (
                    router.canGoBack()
                  ) {
      
                    router.back();
      
                  } else {
      
                    router.push(
                      '/categorias',
                    );
                  }
                }}
              />

      <ScrollView

  style={{
    flex: 1,
  }}

  contentContainerStyle={{

    padding: 16,

    paddingBottom: 120,

  }}

  showsVerticalScrollIndicator={false}

>

  <CategoryHeader
    category={category}
    playersCount={players.length}
  />

  <PlayersList
    players={players}
  />

  <FieldView
    players={players}
    formation={category.formation}
  />

</ScrollView>

    </Screen>

  );

}