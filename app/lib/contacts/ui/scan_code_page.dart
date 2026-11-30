import 'package:flutter/material.dart';
import 'package:mobile_scanner/mobile_scanner.dart';

/// A camera view that reads one QR code and closes with its text. The caller
/// decides whether the text is a contact link; this page only reads codes.
class ScanCodePage extends StatefulWidget {
  const ScanCodePage({super.key});

  @override
  State<ScanCodePage> createState() => _ScanCodePageState();
}

class _ScanCodePageState extends State<ScanCodePage> {
  bool _done = false;

  void _onDetect(BarcodeCapture capture) {
    if (_done) return;
    for (final barcode in capture.barcodes) {
      final text = barcode.rawValue;
      if (text == null || text.isEmpty) continue;
      _done = true;
      Navigator.of(context).pop(text);
      return;
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Scan a contact code')),
      body: MobileScanner(
        onDetect: _onDetect,
        errorBuilder: (context, error) => Center(
          child: Padding(
            padding: const EdgeInsets.all(24),
            child: Text(
              'The camera is not available. Allow camera access for Sotto in '
              'the system settings, then try again.',
              textAlign: TextAlign.center,
            ),
          ),
        ),
      ),
    );
  }
}
