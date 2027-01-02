const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../JS/Factories/AMQInfoFact.js'), 'utf8');
const methods = source.slice(
	source.indexOf('factory.refreshTopics = function()'),
	source.indexOf('factory.isArtemis = function()')
);

function deferred() {
	let resolve, reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return {promise, resolve, reject};
}

const flush = () => new Promise(resolve => setImmediate(resolve));

function subscriptionObjectName(destination = 'orders') {
	return 'org.apache.activemq:type=Broker,brokerName=localhost,'
		+ `destinationType=Topic,destinationName=${destination},`
		+ 'endpoint=Consumer,clientId=client1,consumerId=Durable(sub1)';
}

function topicsSnapshot(destination = 'orders') {
	return {
		[`org.apache.activemq:type=Broker,brokerName=localhost,destinationType=Topic,destinationName=${destination}`]: {
			Name: destination,
			Subscriptions: [{objectName: subscriptionObjectName(destination)}]
		}
	};
}

function factoryHarness() {
	const errors = [];
	const topicRequests = [];
	const detailRequests = [];
	const factory = {
		topicsUrl: 'topics',
		brokername: 'localhost',
		activeConnections: {},
		currentlyRefreshing: [false, false, false, false],
		topics: {},
		filteredTopics: [],
		topicSubscribers: [],
		subscriberTesterList: [],
		loginok: true,
		getPostUrl: () => 'post',
		handleApiError: (response, context) => {
			errors.push({response, context});
			return {};
		},
		stopRefreshTimer: () => {},
		extractProperty: (prop, str) => {
			const match = new RegExp('(' + prop + '=)([^,}]*)').exec(str);
			return (match && match.length > 2) ? match[2] : str;
		}
	};
	const $http = () => {
		const request = deferred();
		topicRequests.push(request);
		return request.promise;
	};
	$http.post = (url, data) => {
		const request = deferred();
		detailRequests.push({url, data, ...request});
		return request.promise;
	};
	vm.runInNewContext(methods, {factory, $http, console: {log() {}}});
	return {factory, errors, topicRequests, detailRequests};
}

test('refresh keeps subscriber counters until the new details arrive', async () => {
	const app = factoryHarness();

	app.factory.refreshTopics();
	app.topicRequests[0].resolve({data: {value: topicsSnapshot()}});
	await flush();

	assert.equal(app.factory.topicSubscribers.length, 1);
	assert.equal(app.detailRequests.length, 1);
	assert.equal(app.detailRequests[0].data.mbean, subscriptionObjectName());

	app.detailRequests[0].resolve({
		data: {value: {EnqueueCounter: 10, DequeueCounter: 9, DispatchedCounter: 10}}
	});
	await flush();
	const firstSubscriber = app.factory.topicSubscribers[0];
	assert.equal(firstSubscriber.properties.EnqueueCounter, 10);

	// Next refresh: the broker answers, but subscriber details are still pending.
	app.factory.refreshTopics();
	app.topicRequests[1].resolve({data: {value: topicsSnapshot()}});
	await flush();

	assert.equal(app.factory.topicSubscribers.length, 1);
	assert.equal(app.factory.topicSubscribers[0], firstSubscriber);
	assert.equal(app.factory.topicSubscribers[0].properties.EnqueueCounter, 10);
	assert.equal(app.factory.topicSubscribers[0].properties.DequeueCounter, 9);
	assert.equal(app.factory.topicSubscribers[0].properties.DispatchedCounter, 10);
	assert.equal(app.detailRequests.length, 2);

	app.detailRequests[1].resolve({
		data: {value: {EnqueueCounter: 12, DequeueCounter: 11, DispatchedCounter: 12}}
	});
	await flush();
	assert.equal(app.factory.topicSubscribers[0].properties.EnqueueCounter, 12);
	assert.equal(app.factory.topicSubscribers[0].properties.DequeueCounter, 11);
	assert.equal(app.factory.topicSubscribers[0].properties.DispatchedCounter, 12);
});

test('refresh replaces the selected topic with the refreshed object', async () => {
	const app = factoryHarness();
	const stale = {Name: 'orders', DequeueCount: 999};
	app.factory.currentTopic = stale;

	app.factory.refreshTopics();
	app.topicRequests[0].resolve({data: {value: topicsSnapshot()}});
	await flush();

	assert.notEqual(app.factory.currentTopic, stale);
	assert.equal(app.factory.currentTopic.Name, 'orders');
	assert.equal(app.factory.currentTopic.DequeueCount, undefined);
});

test('empty subscriber detail response does not blank existing counters', async () => {
	const app = factoryHarness();

	app.factory.refreshTopics();
	app.topicRequests[0].resolve({data: {value: topicsSnapshot()}});
	await flush();
	app.detailRequests[0].resolve({
		data: {value: {EnqueueCounter: 20, DequeueCounter: 19, DispatchedCounter: 20}}
	});
	await flush();
	assert.equal(app.factory.topicSubscribers[0].properties.EnqueueCounter, 20);

	app.factory.refreshTopics();
	app.topicRequests[1].resolve({data: {value: topicsSnapshot()}});
	await flush();
	app.detailRequests[1].resolve({data: {value: {}}});
	await flush();

	assert.equal(app.factory.topicSubscribers[0].properties.EnqueueCounter, 20);
	assert.equal(app.factory.topicSubscribers[0].properties.DequeueCounter, 19);
	assert.equal(app.factory.topicSubscribers[0].properties.DispatchedCounter, 20);
});

test('refresh updates connection state and drops subscribers that disappeared', async () => {
	const app = factoryHarness();

	app.factory.refreshTopics();
	app.topicRequests[0].resolve({data: {value: topicsSnapshot()}});
	await flush();
	app.detailRequests[0].resolve({data: {value: {EnqueueCounter: 3}}});
	await flush();
	assert.equal(app.factory.topicSubscribers[0].Connected, false);

	app.factory.activeConnections = {client1: {}};
	app.factory.refreshTopics();
	app.topicRequests[1].resolve({data: {value: {}}});
	await flush();
	assert.equal(app.factory.topicSubscribers.length, 0);

	app.factory.activeConnections = {};
	app.factory.refreshTopics();
	app.topicRequests[2].resolve({data: {value: topicsSnapshot()}});
	await flush();
	assert.equal(app.factory.topicSubscribers.length, 1);
	assert.equal(app.factory.topicSubscribers[0].Connected, false);
	assert.equal(app.factory.topicSubscribers[0].properties, undefined);
});
