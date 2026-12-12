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
  GetTravelInfo: [travel, 'Empty', 'TravelReply'],
  ClaimInitialItem: [travel, 'Empty', 'TravelReply'],
  PlaceItem: [travel, 'Luggage', 'TravelReply'],
  ClaimLetter: [travel, 'OpenLetters', 'LetterRewards'],
  ClaimSettle: [travel, 'Empty', 'TravelReply'],
  GetDiaries: [travel, 'DiaryQuery', 'Diaries'],
  GetMap: [travel, 'Empty', 'TravelMap'],
  GetCardBook: [book, 'CardQuery', 'AlbumSnapshot'],
  ClaimBookProgressReward: [book, 'AlbumClaim', 'AlbumReceipt'],
  List: [activity, 'ActivityScene', 'SeasonList'],
  Operate: [activity, 'FreeClaim', 'PassReceipt'],
};

const root = new protobuf.Root().loadSync(getResourcePath('proto', 'shop-travel.proto'), { keepCase: true });
const type = name => root.lookupType(`farm.panel.${name}`);

async function rpc(method, input = {}, send = require('../utils/network').sendMsgAsync) {
  const [service, request, reply] = calls[method];
  if (method === 'Operate' && (input.command !== 76 || input.id !== travelPass)) throw new Error('不支持该纪行操作');
  if (method === 'PlaceItem') input = { food: input.food, toy: input.toy, dog: input.dog, host: 0, companionTrip: 0, invite: '' };
  if (method === 'GetDiaries') input = { cursor: 0 };
  const outbound = type(request);
  const payload = outbound.encode(outbound.fromObject(input)).finish();
  const { body } = await send(service, method, payload, 12000);
  if (!body || body.length > 2 * 1024 * 1024) throw new Error('游戏返回的数据大小异常');
  const inbound = type(reply);
  return inbound.toObject(inbound.decode(body), { longs: String, arrays: true });
}

module.exports = { rpc, type };
