const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');

function controller() {
	const scope = {$watch() {}};
	const amqInfo = {info: {}, isArtemis: () => true};
	vm.runInNewContext(fs.readFileSync(path.join(root, 'JS/Controllers/SubscribersCtrl.js'), 'utf8'), {
		app: {controller(name, dependencies) {
			dependencies[dependencies.length - 1](scope, () => {}, amqInfo);
		}}
	});
	return scope;
}

const subscriber = (properties, Durable = true) => ({Durable, properties});

test('highlights durable subscribers with pending messages', () => {
	const scope = controller();
	assert.equal(scope.hasPendingMessages(subscriber({MessageCount: 5, EnqueueCounter: 10, DequeueCounter: 5})), true);
	assert.equal(scope.hasPendingMessages(subscriber({MessageCount: 0, EnqueueCounter: 10, DequeueCounter: 9})), true);
	assert.equal(scope.hasPendingMessages(subscriber({EnqueueCounter: 10, DequeueCounter: 9})), true);
});

test('does not highlight durable subscribers that consumed everything', () => {
	const scope = controller();
	assert.equal(scope.hasPendingMessages(subscriber({MessageCount: 0, EnqueueCounter: 10, DequeueCounter: 10})), false);
	assert.equal(scope.hasPendingMessages(subscriber({EnqueueCounter: 10, DequeueCounter: 10})), false);
});

test('ignores non-durable subscribers and missing properties', () => {
	const scope = controller();
	assert.equal(scope.hasPendingMessages(subscriber({MessageCount: 5, EnqueueCounter: 10, DequeueCounter: 0}, false)), false);
	assert.equal(scope.hasPendingMessages({Durable: true}), false);
	assert.equal(scope.hasPendingMessages(null), false);
});

test('subscriber table binds the pending class to each row', () => {
	const template = fs.readFileSync(path.join(root, 'Templates/Subscribers.html'), 'utf8');
	assert.match(template, /ng-class="\{'subscriber-pending': hasPendingMessages\(ent\)\}"/);
	const css = fs.readFileSync(path.join(root, 'CSS/AMQApp.css'), 'utf8');
	assert.match(css, /\.subscriber_table tr\.subscriber-pending > td/);
});
