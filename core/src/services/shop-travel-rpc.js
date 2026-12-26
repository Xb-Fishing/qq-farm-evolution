'use strict';

const protobuf = require('protobufjs');
const { getResourcePath } = require('../config/runtime-paths');
const { travelPass } = require('./pet-travel-season');

const shop = 'gamepb.shoppb.ShopService';
const travel = 'gamepb.travelpb.TravelService';
const book = 'gamepb.cardbookpb.CardBookService';
const activity = 'gamepb.activitypb.ActivityService';
const calls = {
  RefreshShopInfo: [shop, 'RareQuery', 'RareShop'],
  RefreshShopBuy: [shop, 'RareOrder', 'RareReceipt'],
  BuyGoods: [travel, 'FoodOrder', 'FoodReceipt'],
  GetDogInfo: ['gamepb.dogpb.DogService', 'Empty', 'Guard'],
  DeployDog: ['gamepb.dogpb.DogService', 'GuardAssignment', 'GuardAssignment'],
  WithdrawDog: ['gamepb.dogpb.DogService', 'Empty', 'GuardAssignment'],
  GetTravelInfo: [travel, 'Empty', 'TravelReply'],
  ClaimInitialItem: [travel, 'Empty', 'TravelReply'],
  PlaceItem: [travel, 'Luggage', 'TravelReply'],
  ClaimLetter: [travel, 'OpenLetters', 'LetterRewards'],
  ClaimSettle: [travel, 'Empty', 'TravelReply'],
  GetDiaries: [travel, 'DiaryQuery', 'Diaries'],
  GetMap: [travel, 'Empty', 'TravelMap'],
  ListSentInvites: [travel, 'Empty', 'TravelContacts'],
  ListReceivedInvites: [travel, 'Empty', 'TravelOffers'],
  SendInvite: [travel, 'InviteOrder', 'InviteReceipt'],
  GetDailyQuota: [book, 'Empty', 'CardQuota'],
  GetCardInbox: [book, 'Empty', 'CardInbox'],
  GetFriendCardCounts: [book, 'CardId', 'CardContacts'],
  UnlockCardByFragment: [book, 'CardId', 'CardResult'],
  ClearNewCards: [book, 'CardIds', 'CardIds'],
  GiftCard: [book, 'CardOrder', 'CardGiftReceipt'],
  RequestCard: [book, 'CardOrder', 'CardRequestReceipt'],
  ClaimCardGift: [book, 'CardResponse', 'CardResult'],
  AgreeCardRequest: [book, 'CardResponse', 'CardGiftReceipt'],
  RejectCardRequest: [book, 'CardResponse', 'Empty'],
  GetCardBook: [book, 'CardQuery', 'AlbumSnapshot'],
  ClaimBookProgressReward: [book, 'AlbumClaim', 'AlbumReceipt'],
  List: [activity, 'ActivityScene', 'SeasonList'],
  Operate: [activity, 'FreeClaim', 'PassReceipt'],
};

const root = new protobuf.Root().loadSync(getResourcePath('proto', 'shop-travel.proto'), { keepCase: true });
const type = name => root.lookupType(`farm.panel.${name}`);

// Invitation credentials are reconstructed inside the worker from a fresh
// inbox. A plain request body, even with matching property names, stays solo.
const jointTrips = new WeakSet();
function withInvitation(luggage, offer) {
  // Never copy a solo loadout into a guest request, even from a legacy caller.
  const payload = { dog: luggage.dog, host: offer.gid, companionTrip: offer.trip, invite: offer.token };
  jointTrips.add(payload);
  return Object.freeze(payload);
}

async function rpc(method, input = {}, send = require('../utils/network').sendMsgAsync) {
  const [service, request, reply] = calls[method];
  if (method === 'Operate' && (input.command !== 76 || input.id !== travelPass)) throw new Error('不支持该纪行操作');
  if (method === 'PlaceItem' && !jointTrips.has(input)) input = { food: input.food, toy: input.toy, dog: input.dog, host: 0, companionTrip: 0, invite: '' };
  if (method === 'GetDiaries') input = { cursor: input.cursor || 0, limit: 20 };
  const outbound = type(request);
  const payload = outbound.encode(outbound.fromObject(input)).finish();
  const { body } = await send(service, method, payload, 12000);
  if (!body || body.length > 2 * 1024 * 1024) throw new Error('游戏返回的数据大小异常');
  const inbound = type(reply);
  return inbound.toObject(inbound.decode(body), { longs: String, arrays: true });
}

module.exports = { rpc, type, withInvitation };
