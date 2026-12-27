(function() {
    function isFullscreen() {
        return !!(document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement || document.msFullscreenElement);
    }

    var nativeOpen = window.open;
    if (typeof nativeOpen === 'function') {
        if (typeof Proxy === 'function' && typeof Reflect !== 'undefined') {
            try {
                window.open = new Proxy(nativeOpen, {
                    apply: function(target, thisArg, args) {
                        if (isFullscreen()) return null;
                        return Reflect.apply(target, thisArg, args);
                    }
                });
            } catch (e) {}
        } else {
            window.open = function() {
                if (isFullscreen()) return null;
                return nativeOpen.apply(this, arguments);
            };
        }
    }

    document.addEventListener('click', function(e) {
        if (!isFullscreen()) return;
        var el = e.target;
        while (el && el !== document) {
            if (el.tagName === 'A' && el.target === '_blank') {
                e.preventDefault();
                e.stopImmediatePropagation();
                return;
            }
            el = el.parentNode;
        }
    }, true);

    document.addEventListener('submit', function(e) {
        if (!isFullscreen()) return;
        var form = e.target;
        if (form && form.target === '_blank') {
            e.preventDefault();
            e.stopImmediatePropagation();
        }
    }, true);
})();
