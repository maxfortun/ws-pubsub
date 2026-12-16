import Debug from 'debug';
const debug = Debug('ws-pubsub:handlers:index');

// socket close
const close = ({socket, data}) => {
	debug('Backend requested connection close', data);
	socket.close();
};

// metadata set: merged into the socket's; a key set to null is removed
// (a backend signing a connection out clears who it was)
const set_meta = ({socket, data}) => {
	debug('Backend set metadata', data);
	if(!socket.meta) {
		socket.meta = {};
	}
	for(const [key, value] of Object.entries(data.meta || {})) {
		if(value === null) {
			delete socket.meta[key];
		} else {
			socket.meta[key] = value;
		}
	}
};

export default {
	close,
	set_meta
};

