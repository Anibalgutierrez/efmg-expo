import {
  doc,
  getDoc,
  runTransaction,
  updateDoc,
} from 'firebase/firestore';

import { db }
from '../../firebase/config';

import { User }
from '../../types/user.types';

export async function createUser(
  userId: string,
  user: User
) {
  const userRef = doc(
    db,
    'users',
    userId
  );

  await runTransaction(
    db,
    async (transaction) => {
      const snapshot =
        await transaction.get(userRef);

      if (!snapshot.exists()) {
        transaction.set(userRef, user);
      }
    }
  );
}

export async function getUser(
  userId: string
): Promise<User | null> {

  const docRef = doc(
    db,
    'users',
    userId
  );

  const snapshot =
    await getDoc(docRef);

  if (
    !snapshot.exists()
  ) {
    return null;
  }

  return {
  ...snapshot.data(),
  id: snapshot.id,
} as User;
}

export async function updateUser(
  userId: string,
  data: Partial<User>
): Promise<User> {
  const userRef = doc(
    db,
    'users',
    userId
  );

  await updateDoc(
    userRef,
    data
  );

  const updatedUser = await getUser(userId);

  if (!updatedUser) {
    throw new Error(
      `User profile ${userId} could not be loaded after update.`
    );
  }

  return updatedUser;
}
