package app.vegeveil.map;

import android.os.Bundle;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.activity.EdgeToEdge;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;

/**
 * The only screen of the app: the Capacitor WebView that shows the map, with a back button that walks the
 * app's own history and a WebView that cannot read local files.
 */
public class MainActivity extends BridgeActivity {

    /**
     * Start the screen: draw edge to edge, lock down file access in the WebView and take over the back button.
     *
     * @param savedInstanceState The state saved by a previous instance of this screen, or null on a first start.
     * @return Nothing (void).
     */
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        lockFileAccess();
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            /**
             * Go one step back in the app's history (its #addresses), or leave the app at the first page.
             *
             * @return Nothing (void).
             */
            @Override
            public void handleOnBackPressed() {
                WebView webView = getBridge() == null ? null : getBridge().getWebView();
                if (webView != null && webView.canGoBack()) {
                    webView.goBack();
                    return;
                }
                setEnabled(false);
                getOnBackPressedDispatcher().onBackPressed();
                setEnabled(true);
            }
        });
    }

    /**
     * Forbid the WebView to read file:// and to let file pages reach other files or origins; Capacitor serves
     * the app from https://localhost, so it never needs them.
     *
     * @return Nothing (void).
     */
    private void lockFileAccess() {
        if (getBridge() == null || getBridge().getWebView() == null) {
            return;
        }
        WebSettings settings = getBridge().getWebView().getSettings();
        settings.setAllowFileAccess(false);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
    }
}
