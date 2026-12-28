import { create } from 'zustand';
import { persist } from 'zustand/middleware';

interface CommandFavoritesState {
  favorites: string[];
  toggleFavorite: (name: string) => void;
}

export const useCommandFavoritesStore = create<CommandFavoritesState>()(
  persist(
    (set) => ({
      favorites: [],
      toggleFavorite: (name) =>
        set((state) => ({
          favorites: state.favorites.includes(name)
            ? state.favorites.filter((entry) => entry !== name)
            : [...state.favorites, name],
        })),
    }),
    {
      name: 'command-center.command-favorites',
    },
  ),
);
