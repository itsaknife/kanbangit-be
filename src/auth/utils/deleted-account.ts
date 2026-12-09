export const deletedAccountLogin = (id: string) => `deleted-${id}`;

export const isDeletedAccount = (user: { id: string; login: string }) =>
  user.login === deletedAccountLogin(user.id);
