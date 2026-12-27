(function () {
    try {
        var Native = window.RTCPeerConnection || window.webkitRTCPeerConnection;
        if (!Native) return;
        var Wrapped;
        if (typeof Proxy === 'function' && typeof Reflect !== 'undefined') {
            Wrapped = new Proxy(Native, {
                construct: function (target, args, newTarget) {
                    var safe = Object.assign({}, args[0] || {});
                    safe.iceTransportPolicy = 'relay';
                    var nextArgs = [safe];
                    if (args.length > 1) nextArgs.push(args[1]);
                    return Reflect.construct(target, nextArgs, newTarget);
                }
            });
        } else {
            Wrapped = function (config, constraints) {
                var safe = Object.assign({}, config || {});
                safe.iceTransportPolicy = 'relay';
                return new Native(safe, constraints);
            };
            Wrapped.prototype = Native.prototype;
            Wrapped.generateCertificate = Native.generateCertificate;
        }
        window.RTCPeerConnection = Wrapped;
        if (window.webkitRTCPeerConnection) window.webkitRTCPeerConnection = Wrapped;
    } catch (e) {}
})();
