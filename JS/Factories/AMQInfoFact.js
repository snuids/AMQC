app.factory('amqInfoFactory', ['$timeout','$http', '$location', '$interval', '$q', 'toasty', 'Base64', '$rootScope', 'preferencesFact', 'ProcessorFact',
	function ($timeout,$http, $location, $interval, $q, toasty, Base64, $rootScope, preferencesFact, ProcessorFact) {    	

	var factory = {};
	
	factory.prefs = preferencesFact;
	factory.procs = ProcessorFact;
	factory.connectionDetailsObject=[];
	factory.subscriberTesterList=[];
	factory.subscriberTesterVisible=false;
	
	// queue => stat => processor
	factory.assignedProcs = {};

	/** Reset ALL **/
	factory.resetAll=function()
	{
		factory.loginok=false;
		factory.updates=0;
		factory.stompOnly=false;
	    factory.connectionsData = [
		{
			"key": "Current Number of Connections",
			"values": []
		}
		];
		
	    factory.messagesData = [
		{
			"startValue":-1,
			"startTime":new Date(),
			"key": "Enqueues / Second",
			"values": [],
			 color: 'orange'
		}
		,
		{
			"startValue":-1,
			"startTime":new Date(),
			"key": "Dequeues / Second",
			"values": [],
			color: '#2ca02c'
		}
		];		
	}
		
	factory.getUrlParameter=function(name)
	{
		  url = location.href;
		  name = name.replace(/[\[]/,"\\\[").replace(/[\]]/,"\\\]");
		  var regexS = "[\\?&]"+name+"=([^&#]*)";
		  var regex = new RegExp( regexS );
		  var results = regex.exec( url );
		  return results == null ? null : results[1];		
	}
	
	// Decrypt password from Base64 encoding
	factory.decryptPassword=function(encryptedPassword)
	{
		try {
			// First URL-decode in case the parameter has URL encoding (e.g., %3D for =)
			// Then Base64 decode
			var urlDecoded = decodeURIComponent(encryptedPassword);
			return atob(urlDecoded);
		} catch(e) {
			console.error('Failed to decrypt password:', e);
			console.error('Encrypted password value:', encryptedPassword);
			return null;
		}
	};
	
	// Encrypt password to Base64 for URL usage
	factory.encryptPassword=function(plainPassword)
	{
		try {
			// Just Base64 encode - URL encoding should be done separately when constructing URLs
			return btoa(plainPassword);
		} catch(e) {
			console.error('Failed to encrypt password:', e);
			return null;
		}
	};
	
	factory.addQueueStat = function(queueName) {
		if (queueName in factory.queueStats) {
			//console.log('Trying to add queueStatsItem when it already exists (' + queueName + ')');
			return;
		}
		
		factory.queueStats[queueName] = {};
		console.log('added stats entry for queue ' + queueName);
	}
	
	factory.computeOrderedQueueList=function()
	{
		factory.orderedQueueList=[];
		for ( property in factory.queueStats )
		{
			factory.orderedQueueList.push(property);
		}
		factory.orderedQueueList.sort();
	}
	
	factory.isRefreshing = function() {
		return factory.currentlyRefreshing.indexOf(true) !== -1;
	}
	
	// Enhanced error handler for jolokia API calls
	factory.handleApiError = function(response, context) {
		var errorMsg = '';
		var statusCode = response.status || 0;
		
		console.error('API Error - Context: ' + context + ', Status: ' + statusCode, response);
		
		switch(statusCode) {
			case 401:
				errorMsg = 'Authentication failed. Please check your username and password.';
				factory.connectionError = '<h4>Unauthorized (401)</h4><p>The username or password is incorrect. Please verify your credentials.</p>';
				// Stop refresh timer on auth failure
				factory.stopRefreshTimer();
				factory.connected = false;
				factory.loginok = false;
				break;
				
			case 403:
				errorMsg = 'Access forbidden. You don\'t have permission to access this resource.';
				factory.connectionError = '<h4>Forbidden (403)</h4><p>You do not have sufficient permissions to access this resource.</p>';
				factory.stopRefreshTimer();
				break;
				
			case 404:
				errorMsg = 'Resource not found. The ActiveMQ endpoint may not be available.';
				factory.connectionError = '<h4>Not Found (404)</h4><p>The requested resource was not found. Check if the broker address and port are correct.</p>';
				break;
				
			case 500:
				errorMsg = 'Server error. The ActiveMQ broker encountered an internal error.';
				factory.connectionError = '<h4>Internal Server Error (500)</h4><p>The ActiveMQ broker encountered an error processing your request.</p>';
				break;
				
			case 503:
				errorMsg = 'Service unavailable. The ActiveMQ broker may be starting up or shutting down.';
				factory.connectionError = '<h4>Service Unavailable (503)</h4><p>The broker is temporarily unavailable. It may be starting up or under maintenance.</p>';
				break;
				
			case 0:
			case -1:
				errorMsg = 'Cannot connect to ActiveMQ. Check network connection and CORS settings.';
				factory.connectionError = '<h4>Connection Failed</h4><p>Unable to connect to the broker. Check:</p><ul><li>Broker IP and port are correct</li><li>ActiveMQ is running</li><li>CORS is properly configured</li><li>Network connectivity</li></ul>';
				factory.stopRefreshTimer();
				break;
				
			default:
				errorMsg = 'Unable to connect to ActiveMQ. Status: ' + statusCode;
				if(response.data != null) {
					factory.connectionError = response.data.replace(/<h2>/g, '<h4>').replace(/<\/h2>/g, '</h4>');
				} else {
					factory.connectionError = '<h4>Error (Status: ' + statusCode + ')</h4><p>An unexpected error occurred.</p>';
				}
				break;
		}
		
		// Show toast notification with context
		if(context) {
			toasty.error({
				msg: context + ': ' + errorMsg,
				title: 'Error'
			});
		} else {
			toasty.error({msg: errorMsg});
		}
		
		return {
			message: errorMsg,
			shouldStopRefresh: statusCode === 401 || statusCode === 403 || statusCode === 0 || statusCode === -1
		};
	}
	
	factory.showCORSBanner=function()
	{
		if((factory.login.length>0)&&(window.location.host!=(factory.brokerip+':'+factory.brokerport)))
			return true;
		else
			return false;
	}
		
	factory.stopRefreshTimer = function() {
		if (angular.isDefined(factory.refreshTimer)) {
			console.log('Removing time refresh.');
			$interval.cancel(factory.refreshTimer);
			factory.refreshTimer = undefined;
		}		
	}
	
	factory.setRefresh = function() {
		factory.stopRefreshTimer();
		
		//console.log('new autoRefreshInterval:' + factory.prefs.autoRefreshInterval * 1000);
		
		if(factory.defaultrefreshrate>0)
		{		
			factory.prefs.autoRefreshInterval=factory.defaultrefreshrate;
			factory.defaultrefreshrate=0;
		}
		
		
		if (factory.prefs.autoRefreshInterval > 0)
			factory.refreshTimer = $interval(function() 
			{ 
				//console.log('interval triggered');
				factory.refreshAll(); 
			}, 
			factory.prefs.autoRefreshInterval * 1000);
	}
	
	/* Load Connection Parameters */		
	factory.loadConnectionParameters = function()
	{
		console.log('Loading connection parameters...');
		
		if((typeof(Storage) !== undefined) && localStorage.getItem("amqc.rememberme") !== undefined && localStorage.getItem("amqc.rememberme") === "true") {

		    if(localStorage.getItem("amqc.brokerip") !== undefined)
				factory.brokerip = localStorage.getItem("amqc.brokerip");
			
			if(localStorage.getItem("amqc.brokerport") !== undefined)
				factory.brokerport = parseInt(localStorage.getItem("amqc.brokerport"));
			
			if(localStorage.getItem("amqc.brokername") !== undefined)
				factory.brokername = localStorage.getItem("amqc.brokername");
			
			if(localStorage.getItem("amqc.login") !== undefined)
				factory.login = localStorage.getItem("amqc.login");
			
			if(localStorage.getItem("amqc.password") !== undefined)
				factory.password = localStorage.getItem("amqc.password");
			
			if(localStorage.getItem("amqc.rememberme") !== undefined)
				factory.rememberMe = localStorage.getItem("amqc.rememberme") === "true";
			
			console.log('Loaded from localStorage');
		}
		// Set URI parameters if defined
		var uriparams=["login","password","brokerip","brokername","brokerport","defaultinfotab","defaultrefreshrate"];
		for(var i=0;i<uriparams.length;i++)
		{
			if(factory.getUrlParameter(uriparams[i])!=null) {
				factory[uriparams[i]]=factory.getUrlParameter(uriparams[i]);
				console.log('URL parameter ' + uriparams[i] + '=' + factory.getUrlParameter(uriparams[i]));
			}
		}			
		
		// Handle encrypted password if provided
		if(factory.getUrlParameter("encryptedpassword")!=null)
		{
			var decrypted = factory.decryptPassword(factory.getUrlParameter("encryptedpassword"));
			if(decrypted != null) {
				factory.password = decrypted;
				console.log('Using encrypted password from URL');
			} else {
				toasty.error({
					msg: 'Invalid encrypted password in URL. Please check the Base64 encoding.',
					title: 'Decryption Error'
				});
				console.error('Failed to decrypt password from URL parameter:', factory.getUrlParameter("encryptedpassword"));
			}
		}
		
		factory.brokerport=parseInt(''+factory.brokerport);
		if(factory.getUrlParameter("autologin")=="true")
			factory.autologin=true;
			
		console.log('Connection parameters loaded - brokerip:', factory.brokerip, 'port:', factory.brokerport, 'login:', factory.login, 'autologin:', factory.autologin);
	}

	/* Save Connection Parameters */		
	factory.saveConnectionParameters = function() {
		if (typeof(Storage) === undefined)
			return;							// Sorry! No Web Storage support..
		
		var save = factory.rememberMe;
		
		localStorage.setItem("amqc.brokerip", factory.brokerip);
		localStorage.setItem("amqc.brokerport", factory.brokerport);
		localStorage.setItem("amqc.brokername", factory.brokername);
		localStorage.setItem("amqc.login", save ? factory.login : '');
		localStorage.setItem("amqc.password", save ? factory.password : ''); // TODO: encrypt
		localStorage.setItem("amqc.rememberme", save);
	}
		
	factory.refreshInfo = function() {
		
		if (factory.currentlyRefreshing[0])
			return;							// Hasn't returned from previous call yet
		
		factory.currentlyRefreshing[0] = true;
		
		factory.connecting=true;
		
		$http({
			method: 'GET',
			url: factory.infoUrl,
			timeout:5000
		}).then(function successCallback(response) {
			factory.info=response.data.value;
			
//			console.log(factory.info.TransportConnectors);
			
			factory.filteredInfo=[];
			factory.loginok=true;

			for ( var property in factory.info ) {
				if((property!='AcceptorsAsJSON')
				&&(!(factory.info[property] instanceof Array))
				&&(!(factory.info[property] instanceof Object)))
				{
					var nobj={key:property,value:factory.info[property]};
					factory.filteredInfo.push(nobj);
					if(property=='CurrentConnectionsCount')
					{
						factory.connectionsData[0].values.push([new Date(),parseInt(factory.info[property])]);
						if(factory.connectionsData[0].values.length>factory.MAXGRAPHVALUES)
							factory.connectionsData[0].values.shift();
						
					}					
					else if((property=='TotalEnqueueCount')||(property=='TotalDequeueCount'))
					{
						var k=0;
						if(property=='TotalDequeueCount')
							k=1;
						var mes=factory.messagesData[k];
						if(mes.startValue==-1)
						{
							mes.startValue=parseInt(factory.info[property]);
							mes.lastValue=mes.startValue;
							mes.startTime=new Date();
						}
						else
						{
							var times=(new Date()-mes.startTime)/1000;
							if(times>0)
							{
								mes.values.push([new Date(),(parseInt(factory.info[property])-mes.lastValue)/times]);
								if(mes.values.length>factory.MAXGRAPHVALUES)
									mes.values.shift();
								mes.lastValue=parseInt(factory.info[property]);
								mes.startTime=new Date();
							}
						}
					}

				}
			}
			factory.filteredInfo.sort(function(a, b){return a.key.localeCompare(b.key)});
			factory.connected = true;
			factory.connecting = false;	
			factory.currentlyRefreshing[0] = false;
//			factory.notify();
		}, function errorCallback(response) {
			toasty.error({msg:'Unable to connect to ActiveMQ. Status:' + response.status});
			if(response.data!=null) {
				var errText = (typeof response.data === 'string') ? response.data : (response.data.error || JSON.stringify(response.data));
				factory.connectionError=errText.replace("<h2>","<h4>").replace("</h2>","</h4>");
			}
			factory.connecting=false;
			if(!factory.loginok)
				factory.stopRefreshTimer();
			factory.currentlyRefreshing[0] = false;
		});
	}
	
	factory.refreshQueues = function() {
		
		if (factory.currentlyRefreshing[1])
			return;							// Hasn't returned from previous call yet
		
		factory.currentlyRefreshing[1] = true;
		
		$http({
		  method: 'GET',
		  url: factory.queuesUrl,
		  timeout:5000
		  
		}).then(function successCallback(response) {
		    factory.queues=response.data.value;

			factory.filteredQueues=[];

			for ( var property in factory.queues ) {
				factory.filteredQueues.push(factory.queues[property]);
				
				var queue = factory.queues[property];
								
				factory.addQueueStat(queue.Name);
			
				var qStat = factory.queueStats[queue.Name];
				
				if (factory.assignedProcs[queue.Name] === undefined) {
					factory.assignedProcs[queue.Name] = {};
				}
				
				factory.queueStatsFields = factory.prefs.getActiveFields();
				
				// Delete keys that were existing, but are no longer included in queueStatsFields (user preference change)
				for (var key in qStat)
					if (factory.queueStatsFields.indexOf(key) == -1)
						delete qStat[key];
				

				
				// Grab data for included queueStatsFields
				for (var i in factory.queueStatsFields) {
					var statField = factory.queueStatsFields[i];
					
					
					// Remove old processor in case user changed preference
					if (factory.assignedProcs[queue.Name][statField] !== undefined
						&& factory.assignedProcs[queue.Name][statField].procName != factory.prefs.queueChartFields[statField].procName) {
						delete factory.assignedProcs[queue.Name][statField];
						
						// Restore original name also
						if (qStat[statField] !== undefined) {
							console.log("Restoring statField.key:" + statField);
							qStat[statField].key = statField;
						}
					}
					
					if (qStat[statField] === undefined) {
						qStat[statField] = { key: statField, values: [] };
					}
					
					if (factory.assignedProcs[queue.Name][statField] === undefined) {
						var ProcFunc = factory.procs.getProcessorFromName(factory.prefs.queueChartFields[statField].procName);
						factory.assignedProcs[queue.Name][statField] = new ProcFunc(statField, queue.Name);
						//console.log(ProcFunc);
						qStat[statField].key += factory.assignedProcs[queue.Name][statField].suffixForLegend;
					}
					
					if (qStat[statField].values.length > factory.MAXGRAPHVALUES)
						qStat[statField].values.shift();

					qStat[statField].values.push({x:Math.floor(Date.now()), y:queue[statField]});
					
					// process data to apply changes (e.g. per second) based on selected processor for the field
					factory.assignedProcs[queue.Name][statField].apply(qStat[statField].values);
				}
			}
						
			
			factory.computeOrderedQueueList();

			if(factory.currentQueue)
			{
				var currentQueueName=factory.currentQueue.Name;
				for(var queueKey in factory.queues)
				{
					if(factory.queues[queueKey].Name===currentQueueName)
					{
						factory.currentQueue=factory.queues[queueKey];
						break;
					}
				}
			}

			factory.currentlyRefreshing[1] = false; 
			//console.log(factory.filteredQueues);
		  }, function errorCallback(response) {
			  var errorInfo = factory.handleApiError(response, 'Reading queues');
			  if(errorInfo.shouldStopRefresh || !factory.loginok) {
			  	factory.stopRefreshTimer();
			  }
			  factory.currentlyRefreshing[1] = false;
		  });
	}
	
	factory.refreshTopics = function() {
		
		if (factory.currentlyRefreshing[3])
			return;							// Hasn't returned from previous call yet

		factory.currentlyRefreshing[3] = true;
		
		$http({
		  method: 'GET',
		  url: factory.topicsUrl,
		  timeout:5000
		  
		}).then(function successCallback(response) {
		    factory.topics=response.data.value;

			factory.filteredTopics=[];

			// Reuse existing subscriber objects so their counters (fetched
			// asynchronously by getSubscriberDetails) survive a refresh instead
			// of disappearing until the new detail responses arrive.
			var previousSubscribers=factory.topicSubscribers || [];
			var previousByKey={};
			for ( var p=0 ; p<previousSubscribers.length ; p++ )
			{
				if(previousSubscribers[p] && previousSubscribers[p].subscriberKey)
					previousByKey[previousSubscribers[p].subscriberKey]=previousSubscribers[p];
			}

			var subscribers=[];
			for ( var property in factory.topics ) 
			{
				factory.filteredTopics.push(factory.topics[property]);
				var subs=factory.topics[property].Subscriptions;
				for ( var i=0 ; i<subs.length;i++ ) 
				{
					var obj={};

					obj.DestinationName=factory.extractProperty('destinationName',subs[i].objectName);;
					obj.DestinationType=factory.extractProperty('destinationType',subs[i].objectName);;
					obj.ClientID=factory.extractProperty('clientId',subs[i].objectName);
					var consuid=factory.extractProperty('consumerId',subs[i].objectName);
					obj.OriginalConsumerID=consuid;
					
					if(consuid.indexOf('Durable(')==0)
					{
						consuid=consuid.replace(/Durable\(/,'').replace(/\)/,'');
						obj.Durable=true;
					}
					else
						obj.Durable=false;

					obj.ConsumerID=consuid;
					obj.Connected=factory.activeConnections[obj.ClientID]!=undefined;
					obj.subscriberKey=JSON.stringify([obj.DestinationType,obj.DestinationName,obj.ClientID,obj.OriginalConsumerID]);

					var existing=previousByKey[obj.subscriberKey];
					if(existing)
					{
						existing.DestinationName=obj.DestinationName;
						existing.DestinationType=obj.DestinationType;
						existing.ClientID=obj.ClientID;
						existing.OriginalConsumerID=obj.OriginalConsumerID;
						existing.ConsumerID=obj.ConsumerID;
						existing.Durable=obj.Durable;
						existing.Connected=obj.Connected;
						obj=existing;
					}

					if(obj.Durable)
					{
						factory.getSubscriberDetails(obj);
					}

									
					subscribers.push(obj);
				}
			}
			factory.topicSubscribers=subscribers;

			if(factory.currentTopic)
			{
				var currentTopicName=factory.currentTopic.Name;
				for(var topicKey in factory.topics)
				{
					if(factory.topics[topicKey].Name===currentTopicName)
					{
						factory.currentTopic=factory.topics[topicKey];
						break;
					}
				}
			}

			factory.currentlyRefreshing[3] = false;
			
		  }, function errorCallback(response) {
			  var errorInfo = factory.handleApiError(response, 'Reading topics');
			  if(errorInfo.shouldStopRefresh || !factory.loginok) {
			  	factory.stopRefreshTimer();
			  }
			  factory.currentlyRefreshing[3] = false;
		  });
	}
	
	factory.getSubscriberDetails = function(obj,isTester)
	{		
		var postUrl=factory.getPostUrl();
		
		var data={
		    "type":"read",
		    "mbean":"org.apache.activemq:type=Broker,brokerName="+factory.brokername+",destinationType="+obj.DestinationType+",destinationName="+obj.DestinationName+",endpoint=Consumer,clientId="+obj.ClientID.replace(/:/g,'_')+",consumerId="+obj.OriginalConsumerID.replace(/:/g,'_')
		};
//		alert(data.mbean);
		//alert(JSON.stringify(data));
		
		$http.post(postUrl, data, {})
		.then(function successCallback(response) {
			var value=response.data.value || {};
			if(value && typeof value==='object' && value.EnqueueCounter===undefined)
			{
				var keys=Object.keys(value);
				if(keys.length===1 && value[keys[0]] && typeof value[keys[0]]==='object')
					value=value[keys[0]];
			}
			// Keep the previous counters if the broker returned no statistics
			// (transient empty/not-found response) instead of blanking the row.
			var hasCounters=(value && typeof value==='object' && value.EnqueueCounter!==undefined);
			var hadCounters=(obj.properties && typeof obj.properties==='object' && obj.properties.EnqueueCounter!==undefined);
			if(hasCounters || !hadCounters)
				obj.properties=value;
			
			if(isTester)
			{
				obj.isOk=((obj.properties.EnqueueCounter==obj.properties.DequeueCounter)
					&&(obj.properties.EnqueueCounter==obj.properties.DispatchedCounter));
												
				//if(!obj.isOk)
				factory.subscriberTesterList.push(obj);
			}
			
		  }, function errorCallback(response) {
		    factory.handleApiError(response, 'Reading subscriber details');
		  });

	}

	factory.isArtemis = function() {
		return !!(factory.info && String(factory.info.BrokerType || '').toLowerCase() === 'artemis');
	}
	
	/* Connections */
	
	factory.refreshConnections = function() {
		
		if (factory.currentlyRefreshing[2])
			return;							// Hasn't returned from previous call yet

		factory.currentlyRefreshing[2] = true;
		
		var connectorName = this.selectedConnector;
		
//		if (this.selectedConnector === 'all')
			connectorName = '*';
		
		var curl=factory.connectionsUrl.replace(/CONNECTORNAME/g, connectorName);
		
		$http({
		  method: 'GET',
		  url: curl,
		  timeout:5000
		  
		}).then(function successCallback(response) {
		    factory.connections=response.data.value;

			factory.filteredConnections=[];
			factory.activeConnections={};

			for ( property in factory.connections ) {
				
//				console.log(factory.extractProperty("connectorName",property));
				factory.connections[property].ConnectorName=factory.extractProperty("connectorName",property);
					factory.filteredConnections.push(factory.connections[property]);
					factory.activeConnections[factory.connections[property].ClientId.replace(/:/g,'_')]=factory.connections[property];
			}
			factory.currentlyRefreshing[2] = false;
		  }, function errorCallback(response) {
			  var errorInfo = factory.handleApiError(response, 'Reading connections');
			  if(errorInfo.shouldStopRefresh || !factory.loginok) {
			  	factory.stopRefreshTimer();
			  }
			  factory.currentlyRefreshing[2] = false;
		  });
	}
	
	factory.computeConnectionDetails = function(ent)
	{
		factory.currentConnection=ent;

		if(ent==null)
			return;
		var postUrl=factory.getPostUrl();
		
		var data={
		    "type":"read",
		    "mbean":"org.apache.activemq:type=Broker,brokerName="+factory.brokername+",destinationType=*,destinationName=*,endpoint=Consumer,clientId="+ent.ClientId.replace(/:/g,'_')+",consumerId=*"
		};
		
		$http.post(postUrl, data, {})
		.then(function successCallback(response) {
			factory.connectionDetailsObject=[];


			for ( property in response.data.value ) {
					factory.connectionDetailsObject.push(response.data.value[property]);

			}
			factory.detailsComputingUnderway=false;
		  }, function errorCallback(response) {
	    factory.handleApiError(response, 'Reading connection details');
		  });
	}

	/* Durables */

	factory.deleteDurableSubscriber=function(durablesub)
	{
		var postUrl=factory.getPostUrl();
						
		var data={
		    "type":"exec",
		    "mbean":"org.apache.activemq:type=Broker,brokerName="+factory.brokername+",destinationType=Topic,destinationName="+durablesub.DestinationName+",endpoint=Consumer,clientId="
				+durablesub.ClientID+",consumerId="+durablesub.OriginalConsumerID,
			"operation":"destroy"
		};
		
		$http.post(postUrl, data, {})
		.then(function successCallback(response) {
			toasty.success({msg:'Durable subscriber ' + durablesub.OriginalConsumerID + ' deleted'});
			factory.refreshAll();

		}, function errorCallback(response) {
			factory.handleApiError(response, 'Deleting durable subscriber ' + durablesub.OriginalConsumerID);
			console.log(response);
		  });
	}
	
	factory.createDurableSubscriber=function(newDurableSubscriber,newDurableClientID,newDurableTopic,newDurableSelector)
	{
		var postUrl=factory.getPostUrl();
		var selector=null;
		if(newDurableSelector!='')
			selector=newDurableSelector;
						
		var data={
		    "type":"exec",
		    "mbean":"org.apache.activemq:type=Broker,brokerName="+factory.brokername,
			"operation":"createDurableSubscriber",
			"arguments":[newDurableClientID,newDurableSubscriber,newDurableTopic,selector]
		};
		
		console.log(data);
		
		$http.post(postUrl, data, {})
		.then(function successCallback(response) {
			toasty.success({msg:'Durable subscriber ' + newDurableSubscriber + ' created'});
			factory.refreshAll();
			

		}, function errorCallback(response) {
			factory.handleApiError(response, 'Creating durable subscriber ' + newDurableSubscriber);
			console.log(response);
		  });
	}

	/* Queues */

	factory.createNewQueue=function(queueName,queueAction)
	{
		var postUrl=factory.getPostUrl();
						
		var data={
		    "type":"exec",
		    "mbean":"org.apache.activemq:type=Broker,brokerName="+factory.brokername,
			"operation":"addQueue",
			"arguments":[queueName]
		};
		
		console.log(data);
		
		$http.post(postUrl, data, {})
		.then(function successCallback(response) {
			toasty.success({msg:'Queue ' + queueName + ' created'});
					console.log(response);
			factory.refreshAll();

		  }, function errorCallback(response) {
			  factory.handleApiError(response, 'Creating queue ' + queueName);
			console.log(response);
		  });
		
	}

	factory.getUnusedQueues=function()
	{
		return $http({method:'GET', url:factory.queuesUrl, timeout:5000})
			.then(function(response) {
				if(response.data.status!==200 || !response.data.value ||
					typeof response.data.value!=='object')
					return $q.reject({status:500, data:'Unable to verify queue consumers and size.'});
				return Object.keys(response.data.value).map(function(key) {
					return response.data.value[key];
				}).filter(function(queue) {
					return queue && typeof queue.Name==='string' &&
						queue.ConsumerCount===0 && queue.QueueSize===0;
				});
			}).catch(function(response) {
				factory.handleApiError(response, 'Checking empty queues without consumers');
				return $q.reject(response);
			});
	}

	factory.deleteQueue = function(queueName,queueAction,skipRefresh) {
		var postUrl=factory.getPostUrl();
						
		var data={
		    "type":"exec",
		    "mbean":"org.apache.activemq:type=Broker,brokerName="+factory.brokername,
			"operation":"removeQueue",
			"arguments":[queueName]
		};
		
		console.log(data);
		
		return $http.post(postUrl, data, {})
		.then(function successCallback(response) {
			if(response.data.status!==200)
				return $q.reject({status:500, data:'Broker refused to delete queue '+queueName});
			if(!skipRefresh)
			{
				toasty.success({msg:'Queue ' + queueName+' deleted'});
				factory.refreshAll();
			}
			console.log(response);
			return response;
			}).catch(function errorCallback(response) {
			factory.handleApiError(response, 'Deleting queue ' + queueName);
			console.log(response);
			return $q.reject(response);
		  });
	}
	
	/* Topic */

	factory.createNewTopic=function(topicName,queueAction)
	{
		var postUrl=factory.getPostUrl();
						
		var data = {
		    "type":"exec",
		    "mbean":"org.apache.activemq:type=Broker,brokerName="+factory.brokername,
			"operation":"addTopic",
			"arguments":[topicName]
		};
		
		console.log(data);
		
		$http.post(postUrl, data, {})
		.then(function successCallback(response) {
			toasty.success('Topic ' + topicName + ' created.');
			console.log(response);
			factory.refreshAll();

		}, function errorCallback(response) {
			factory.handleApiError(response, 'Creating topic ' + topicName);
			console.log(response);
		});		
	}	
	
	factory.getUnusedTopics=function()
	{
		return $q.all([
			$http({method:'GET', url:factory.topicsUrl, timeout:5000}),
			$http({method:'GET', url:factory.infoUrl, timeout:5000})
		]).then(function(responses) {
			var topics=responses[0].data.value;
			var info=responses[1].data.value;
			if(responses[0].data.status!==200 || responses[1].data.status!==200 ||
				!topics || !info || !Array.isArray(info.DurableTopicSubscribers) ||
				!Array.isArray(info.InactiveDurableTopicSubscribers))
				return $q.reject({status:500, data:'Unable to verify topics and durable subscriptions.'});

			var protectedTopics=[];
			var subscribers=info.DurableTopicSubscribers.concat(info.InactiveDurableTopicSubscribers);
			for(var i=0;i<subscribers.length;i++)
			{
				var objectName=subscribers[i].objectName;
				if(typeof objectName!=='string' || !/(^|,)destinationName=[^",\\]+(,|$)/.test(objectName))
					return $q.reject({status:500, data:'Unable to identify a durable subscription destination.'});
				var name=factory.extractProperty('destinationName',objectName);
				protectedTopics.push(name);
			}

			return Object.keys(topics).map(function(key) { return topics[key]; })
				.filter(function(topic) {
					return typeof topic.Name==='string' && topic.ConsumerCount===0 &&
						topic.Name.indexOf('ActiveMQ.Advisory.')!==0 &&
						Array.isArray(topic.Subscriptions) && topic.Subscriptions.length===0 &&
						protectedTopics.indexOf(topic.Name)===-1;
				});
		}).catch(function(response) {
			factory.handleApiError(response, 'Checking topics without consumers');
			return $q.reject(response);
		});
	}

	factory.deleteTopic=function(topicName,queueAction,skipRefresh)
	{
		var postUrl=factory.getPostUrl();
						
		var data={
		    "type":"exec",
		    "mbean":"org.apache.activemq:type=Broker,brokerName="+factory.brokername,
			"operation":"removeTopic",
			"arguments":[topicName]
		};
		
		console.log(data);
		
		return $http.post(postUrl, data, {})
		.then(function successCallback(response) {
			if(response.data.status!==200)
				return $q.reject({status:500, data:'Broker refused to delete topic '+topicName});
			console.log(response);
			if(!skipRefresh)
				factory.refreshAll();
			return response;
		  }).catch(function errorCallback(response) {
		    factory.handleApiError(response, 'Deleting topic ' + topicName);
			console.log(response);
			return $q.reject(response);
		  });
		
//		this.execQueue(queueName,'purge','Queue');
	}
	
	/* Delete Message */
	
	factory.deleteMessage = function(queueType, queueName, msgId) {
		var execUrl = factory.execUrl;
						
		var data={
		    "type":"exec",
		    "mbean":"org.apache.activemq:type=Broker,brokerName=" + factory.brokername + ",destinationType=" + queueType + ",destinationName=" + queueName,
			"operation":"removeMessage",
			"arguments":[msgId]
		};
		
		console.log(JSON.stringify(data));
		
		return $q(function(resolve, reject) {
			$http.post(execUrl, data, {})
				.then(function successCallback(response) {
					console.log(response);
					factory.refreshAll();
					resolve(true);
				}, function errorCallback(response) {
					factory.handleApiError(response, 'Deleting message ' + msgId);
					console.log(response);
					reject(false);				
				})
		});
	}

	factory.resetStatsTopic=function(topicName)
	{
		this.execQueue(topicName,'resetStatistics','Topic');
	}

	factory.purgeQueue=function(queueName,queueAction)
	{
		// Explicit no-arg signature: ActiveMQ 6.3+ also exposes purge(long),
		// so Jolokia rejects the bare overloaded "purge" operation name.
		this.execQueue(queueName,'purge()','Queue');
	}		
	
	factory.resetStatsQueue=function(queueName)
	{
		this.execQueue(queueName,'resetStatistics','Queue');
	}
	
	factory.execQueue=function(queueName,queueAction,queueType)
	{
		var postUrl=factory.getPostUrl();

		var data={
		    "type":"exec",
		    "mbean":"org.apache.activemq:type=Broker,brokerName="+factory.brokername+",destinationType="+queueType+",destinationName="+queueName,
			"operation":queueAction
		};

		$http.post(postUrl, data, {})
		.then(function successCallback(response) {
			console.log(response);
			factory.refreshAll();
		  }, function errorCallback(response) {
		    factory.handleApiError(response, 'Executing queue operation');
		  });
	}
	
	factory.bin2String=function(array) {
	  var result = "";
	  for (var i = 0; i < array.length; i++) {
	    result += String.fromCharCode(parseInt(array[i]));
	  }
	  return result;
	}
	
	factory.browseQueue=function(queueName)
	{
		var postUrl=factory.getPostUrl();
						
		var data={
		    "type":"exec",
			"mbean":"org.apache.activemq:type=Broker,brokerName="+factory.brokername+",destinationType=Queue,destinationName="+queueName,
			"operation":"browse()"
		};
		
		console.log(data);
		
		$http.post(postUrl, data, {})
		.then(function successCallback(response) {
			console.log(response);
			factory.queueMessages=[];
			for(var i=0;i<response.data.value.length;i++)
			{
				if(response.data.value[i].Text==undefined)
					response.data.value[i].Text=factory.bin2String(response.data.value[i].BodyPreview);
				if(response.data.value[i].JMSTimestamp==undefined)
					response.data.value[i].JMSTimestamp=response.data.value[i].timestamp;
				factory.queueMessages.push(response.data.value[i]);
			}


		  }, function errorCallback(response) {
		    factory.handleApiError(response, 'Browsing queue ' + queueName);
			console.log(response);
		  });
	}
	
	factory.sendMessage=function(destType,destName,text,properties,repeat)
	{
		var postUrl=factory.getAPIUrl()+"message/"+destName+"?type="+destType.toLowerCase()+properties;
				
		var data=text;
//		console.log(data);

		for(var j=0;j<repeat;j++)
		{
			$http.post(postUrl, data, {})
			.then(function successCallback(response) {
				if((response.data!=null)&&(response.data.error!=null))
				{
					toasty.error(response.data.error);
				}
				else
					toasty.success("Message sent.");	

			  }, function errorCallback(response) {
				  	console.log(response);
				  	factory.handleApiError(response, 'Sending message');
					console.log(response);
			  });
		  }
	}
	
	factory.getPostUrl = function() {
		return factory.postUrl;
	}
	
	factory.getAPIUrl = function() {
		return factory.apiUrl;
	}		
	
	factory.refreshAll = function() {

		if (factory.isRefreshing()) {
			toasty.warning({msg:'Already in a refresh cycle'});
			return;
		}
		
		factory.refreshInfo();
		factory.refreshQueues();
		factory.refreshConnections();	
		factory.refreshTopics();	
		factory.updates++;
	}
	
	factory.extractProperty = function(prop,str) {
		if((str==null)||(str == undefined))
			return '';
		var re=new RegExp("("+prop+"=)([^,}]*)"); 
		var res=re.exec(str);

		if((res!=null)&&(res.length>2))
			return res[2];
		return str;		
	}
	
	factory.getTypeOf=function(value)
	{
		return typeof(value);
	}
	
	factory.prepareURLs = function() {

		var urlprefix=""
		if(factory.getUrlParameter("urlprefix")!=null)
			urlprefix=factory.getUrlParameter("urlprefix");


		factory.infoUrl='http://REPLACEIP:REPLACEPORT/'+urlprefix+'api/jolokia/read/org.apache.activemq:type=Broker,brokerName=REPLACEBROKERNAME';
		factory.queuesUrl='http://REPLACEIP:REPLACEPORT/'+urlprefix+'api/jolokia/read/org.apache.activemq:type=Broker,brokerName=REPLACEBROKERNAME,destinationType=Queue,destinationName=*';
		factory.topicsUrl='http://REPLACEIP:REPLACEPORT/'+urlprefix+'api/jolokia/read/org.apache.activemq:type=Broker,brokerName=REPLACEBROKERNAME,destinationType=Topic,destinationName=*';
		factory.connectionsUrl='http://REPLACEIP:REPLACEPORT/'+urlprefix+'api/jolokia/read/org.apache.activemq:type=Broker,brokerName=REPLACEBROKERNAME,connector=clientConnectors,connectorName=CONNECTORNAME,connectionViewType=clientId,connectionName=*';	
		factory.execUrl='http://REPLACEIP:REPLACEPORT/'+urlprefix+'api/jolokia/exec/org.apache.activemq:type=Broker,brokerName=REPLACEBROKERNAME,destinationType=QUEUETYPE,destinationName=QUEUENAME/QUEUEACTION';
		factory.postUrl='http://REPLACEIP:REPLACEPORT/'+urlprefix+'api/jolokia';		
		factory.apiUrl='http://REPLACEIP:REPLACEPORT/'+urlprefix+'api/';		
		
		var protocolrep="http://";
		if(location.href.indexOf("https://")==0 || Number(factory.brokerport)===443)
			protocolrep="https://"

		
		

		factory.infoUrl=factory.infoUrl.replace(/http:\/\//g,protocolrep).replace(/REPLACEIP/g,factory.brokerip).replace(/REPLACEPORT/g,factory.brokerport).replace(/REPLACEBROKERNAME/g,factory.brokername);
		factory.queuesUrl=factory.queuesUrl.replace(/http:\/\//g,protocolrep).replace(/REPLACEIP/g,factory.brokerip).replace(/REPLACEPORT/g,factory.brokerport).replace(/REPLACEBROKERNAME/g,factory.brokername);
		factory.topicsUrl=factory.topicsUrl.replace(/http:\/\//g,protocolrep).replace(/REPLACEIP/g,factory.brokerip).replace(/REPLACEPORT/g,factory.brokerport).replace(/REPLACEBROKERNAME/g,factory.brokername);
		factory.connectionsUrl=factory.connectionsUrl.replace(/http:\/\//g,protocolrep).replace(/REPLACEIP/g,factory.brokerip).replace(/REPLACEPORT/g,factory.brokerport).replace(/REPLACEBROKERNAME/g,factory.brokername);
		factory.execUrl=factory.execUrl.replace(/http:\/\//g,protocolrep).replace(/REPLACEIP/g,factory.brokerip).replace(/REPLACEPORT/g,factory.brokerport).replace(/REPLACEBROKERNAME/g,factory.brokername);
		factory.postUrl=factory.postUrl.replace(/http:\/\//g,protocolrep).replace(/REPLACEIP/g,factory.brokerip).replace(/REPLACEPORT/g,factory.brokerport).replace(/REPLACEBROKERNAME/g,factory.brokername);			
		factory.apiUrl=factory.apiUrl.replace(/http:\/\//g,protocolrep).replace(/REPLACEIP/g,factory.brokerip).replace(/REPLACEPORT/g,factory.brokerport).replace(/REPLACEBROKERNAME/g,factory.brokername);			

	}

	factory.MAXGRAPHVALUES=100;
	factory.resetAll();

	factory.subscribe= function(scope, callback) {
        var handler = $rootScope.$on('amq_info_updated', callback);
        scope.$on('$destroy', handler);
    };

    factory.notify= function() {
        $rootScope.$emit('amq_info_updated');
    };
	
	factory.checkSubscribers=function()
	{				
		factory.subscriberTesterList=[];
		factory.subscriberTesterVisible=true;
		for(var i=0;i<factory.topicSubscribers.length;i++)
		{			
			factory.getSubscriberDetails(factory.topicSubscribers[i],true);
		}
	}
	
	factory.closeCheckSubscribers=function()
	{
		factory.subscriberTesterVisible=false;
		
	}

	//factory.hideAdvisoryQueues = true;

	factory.login = "";
	factory.password = "";
	factory.brokername = "localhost";
	factory.brokerip = "127.0.0.1";
	factory.brokerport = 8161;
	factory.connected = false;
	factory.connecting = false;
	factory.rememberMe = false;
	factory.defaultinfotab=0;
	factory.host=location.host;
	factory.defaultrefreshrate=0;
	
	factory.queueMessages = [];
	factory.orderedQueueList=[];
	factory.queueStats = {}; // TODO: document internals
	factory.queueStatsFields = []; // [ 'QueueSize', 'EnqueueCount' ];//, 'ConsumerCount' ]; // TODO: user selectable from UI
	
	factory.connectionError="";
		
	// 0 - Info, 1 - Queues, 2 - Connections, 3 - Topics
	factory.currentlyRefreshing = [false, false, false, false];
	
	factory.refreshTimer = undefined;
    
	factory.loadConnectionParameters();
	if (factory.rememberMe)
		factory.prefs.load();
	
	factory.info={};
	factory.activeConnections={};
	factory.filteredInfo=[];
	factory.filteredQueues=[];
	factory.filteredTopics=[];		
	factory.filteredConnections=[];		
	factory.topicSubscribers=[];	
	
	factory.selectedConnector = '';
	
	
	
    return factory;
}]);
