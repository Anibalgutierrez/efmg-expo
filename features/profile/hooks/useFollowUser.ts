import {
  useEffect,
  useState,
} from 'react';

import {
  followUser,
  unfollowUser,
  subscribeToFollowStatus,
} from '../../../services/users/follow.service';

import {
  getUser,
} from '../../../services/users/users.service';

import {
  useUserStore,
} from '../../../store/useUserStore';

export default function useFollowUser(

  currentUserId?: string,
  targetUserId?: string

) {

  const setUser =
    useUserStore(
      (state) => state.setUser
    );

  const [
    following,
    setFollowing,
  ] = useState(false);

  const [
    loading,
    setLoading,
  ] = useState(false);

  useEffect(() => {

    if (
      !currentUserId ||
      !targetUserId
    ) {
      return;
    }

    const unsubscribe =
      subscribeToFollowStatus(

        currentUserId,
        targetUserId,

        setFollowing
      );

    return unsubscribe;

  }, [
    currentUserId,
    targetUserId,
  ]);

  async function toggleFollow(): Promise<boolean> {

    if (
      !currentUserId ||
      !targetUserId
    ) {
      return false;
    }

    if (loading) {
      return false;
    }

    try {

      setLoading(true);

      if (following) {

        await unfollowUser(

          currentUserId,
          targetUserId
        );

      } else {

        await followUser(

          currentUserId,
          targetUserId
        );
      }

      const updatedCurrentUser = await getUser(currentUserId);
      if (updatedCurrentUser) {
        setUser(updatedCurrentUser);
      }

      return true;

    } catch (error) {

      console.log(
        'Follow error:',
        error
      );

      return false;

    } finally {

      setLoading(false);
    }
  }

  return {

    following,

    loading,

    toggleFollow,
  };
}
