import { Api, errors, Logger, sessions, TelegramClient, utils } from "teleproto";
import { LogLevel } from "teleproto/extensions/Logger.js";
import type { Account, AdminRightsFlag, ApiCredentials, MemberStatus, Telegram } from "./commands.ts";

export interface Prompts {
  ask: (question: string) => Promise<string>;
  askHidden: (question: string) => Promise<string>;
  out: (line: string) => void;
}

type AdminRightsParams = NonNullable<ConstructorParameters<typeof Api.ChatAdminRights>[0]>;

const ADMIN_RIGHTS_FIELDS: Record<AdminRightsFlag, keyof AdminRightsParams> = {
  change_info: "changeInfo",
  post_messages: "postMessages",
  edit_messages: "editMessages",
  delete_messages: "deleteMessages",
  ban_users: "banUsers",
  invite_users: "inviteUsers",
  pin_messages: "pinMessages",
  add_admins: "addAdmins",
  anonymous: "anonymous",
  manage_call: "manageCall",
  other: "other",
  manage_topics: "manageTopics",
  post_stories: "postStories",
  edit_stories: "editStories",
  delete_stories: "deleteStories",
  manage_direct_messages: "manageDirectMessages",
  manage_ranks: "manageRanks",
};

function client(credentials: ApiCredentials, session: InstanceType<typeof sessions.StringSession>): TelegramClient {
  return new TelegramClient(session, credentials.apiId, credentials.apiHash, { connectionRetries: 3, baseLogger: new Logger(LogLevel.ERROR) });
}

function account(telegram: TelegramClient): Account {
  let dialogsLoaded = false;
  // A new session knows no access hash, and a user account cannot resolve a channel id without one:
  // loading the dialogs once fills the client's entity cache with the groups the user is in.
  async function group(chatId: number): Promise<Api.TypeInputPeer> {
    if (!dialogsLoaded) {
      await telegram.getDialogs();
      dialogsLoaded = true;
    }
    return telegram.getInputEntity(chatId);
  }

  return {
    async createSupergroup(title, forum) {
      const updates = await telegram.invoke(new Api.channels.CreateChannel({ megagroup: true, forum, title, about: "" }));
      const created = "chats" in updates ? updates.chats.find((chat) => chat instanceof Api.Channel) : undefined;
      if (!created) throw new Error("Telegram did not return the new group");
      return Number(utils.getPeerId(created));
    },
    async getGroup(chatId) {
      const entity = await telegram.getEntity(await group(chatId));
      if (!(entity instanceof Api.Channel) || !entity.megagroup) throw new Error(`chat ${chatId} is not a supergroup`);
      return { title: entity.title, creator: entity.creator === true, forum: entity.forum === true };
    },
    async deleteGroup(chatId) {
      await telegram.invoke(new Api.channels.DeleteChannel({ channel: await group(chatId) }));
    },
    async getUser(username) {
      const entity = await telegram.getEntity(username);
      return { bot: entity instanceof Api.User && entity.bot === true };
    },
    async getMemberStatus(chatId, username): Promise<MemberStatus> {
      try {
        const { participant } = await telegram.invoke(new Api.channels.GetParticipant({ channel: await group(chatId), participant: username }));
        if (participant instanceof Api.ChannelParticipantCreator) return "creator";
        if (participant instanceof Api.ChannelParticipantAdmin) return "admin";
        if (participant instanceof Api.ChannelParticipantBanned) return "banned";
        if (participant instanceof Api.ChannelParticipantLeft) return "left";
        return "member";
      } catch (error) {
        if (error instanceof errors.RPCError && error.errorMessage === "USER_NOT_PARTICIPANT") return "left";
        throw error;
      }
    },
    async invite(chatId, username) {
      await telegram.invoke(new Api.channels.InviteToChannel({ channel: await group(chatId), users: [username] }));
    },
    async setAdminRights(chatId, username, flags) {
      const rights: AdminRightsParams = {};
      for (const flag of flags) rights[ADMIN_RIGHTS_FIELDS[flag]] = true;
      await telegram.invoke(new Api.channels.EditAdmin({ channel: await group(chatId), userId: username, adminRights: new Api.ChatAdminRights(rights), rank: "" }));
    },
    async setBanned(chatId, username, banned) {
      const bannedRights = new Api.ChatBannedRights({ viewMessages: banned, untilDate: 0 });
      await telegram.invoke(new Api.channels.EditBanned({ channel: await group(chatId), participant: username, bannedRights }));
    },
    async logOut() {
      await telegram.invoke(new Api.auth.LogOut());
    },
    async close() {
      await telegram.destroy();
    },
  };
}

export function teleprotoTelegram(credentials: ApiCredentials, prompts: Prompts): Telegram {
  return {
    async login() {
      const session = new sessions.StringSession("");
      const telegram = client(credentials, session);
      try {
        await telegram.start({
          phoneNumber: () => prompts.ask("Phone number, in international format: "),
          phoneCode: () => prompts.ask("Login code Telegram sent you: "),
          password: (hint) => prompts.askHidden(`Two-step verification password${hint ? ` (hint: ${hint})` : ""}: `),
          onError: async (error) => {
            prompts.out(`Telegram refused the login: ${error.message}`);
            return true;
          },
        });
        const me = await telegram.getMe();
        return { session: session.save(), user: [me.firstName, me.username ? `(@${me.username})` : ""].filter(Boolean).join(" ") };
      } finally {
        await telegram.destroy();
      }
    },
    async open(saved) {
      const telegram = client(credentials, new sessions.StringSession(saved));
      await telegram.connect();
      if (!(await telegram.checkAuthorization())) {
        await telegram.destroy();
        return undefined;
      }
      return account(telegram);
    },
  };
}
