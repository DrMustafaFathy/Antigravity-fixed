(function() {
    var revoke = URL.revokeObjectURL;
    if (typeof revoke !== 'function') return;
    if (typeof Proxy === 'function' && typeof Reflect !== 'undefined') {
        try {
            URL.revokeObjectURL = new Proxy(revoke, {
                apply: function(target, thisArg, args) {
                    var url = args[0];
                    setTimeout(function() {
                        try { Reflect.apply(target, URL, [url]); } catch (e) {}
                    }, 60000);
                }
            });
            return;
        } catch (e) {}
    }
    URL.revokeObjectURL = function(url) {
        setTimeout(function() {
            try { revoke.call(URL, url); } catch (e) {}
        }, 60000);
    };
})();
