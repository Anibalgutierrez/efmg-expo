import {
  updateUser as updateUserDocument,
} from './users.service';

type UpdateUserParams = {

  userId: string;

  data: {

    name?: string;

    bio?: string;

    avatar?: string;
  };
};

export async function updateUser({

  userId,
  data,

}: UpdateUserParams) {
  await updateUserDocument(userId, data);
}
