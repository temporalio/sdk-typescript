The client and Cloud Operations client now receive gRPC responses of up to 128 MB by default, as intended; a misspelled channel argument had left the limit at 4 MB.
